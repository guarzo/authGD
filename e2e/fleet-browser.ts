import { readFileSync } from "node:fs";
import {
  request as playwrightRequest,
  test as base,
  expect,
  type APIRequestContext,
  type APIResponse,
  type BrowserContext,
  type Route,
} from "@playwright/test";
import { BASE_URL, FLEET_INTEGRATIONS, WORKTREE_ROOT } from "./env";
import { fleetClient, type FixtureConnection, type FleetClient } from "./fleet-fixtures";
import { FLEET_CONNECTION_FILE } from "./fleet-server";

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

export async function disposeFleetResources(disposers: Array<() => Promise<void>>) {
  const failures: unknown[] = [];
  // A failed boundary drain must not strand the fixture and callback listeners.
  for (const dispose of disposers.reverse()) {
    try {
      await dispose();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "[fleet-e2e] cleanup failed");
}

type RequestMethod = "delete" | "fetch" | "get" | "head" | "patch" | "post" | "put";
type HttpMethod = "DELETE" | "GET" | "HEAD" | "PATCH" | "POST" | "PUT";
const requestMethods = new Set<RequestMethod>([
  "delete",
  "fetch",
  "get",
  "head",
  "patch",
  "post",
  "put",
]);

function requestHttpMethod(
  method: RequestMethod,
  options: Record<string, unknown>,
): HttpMethod {
  if (method !== "fetch") return method.toUpperCase() as HttpMethod;
  return String(options.method ?? "GET").toUpperCase() as HttpMethod;
}

function invokeRequest(
  request: APIRequestContext,
  method: RequestMethod,
  args: unknown[],
): Promise<APIResponse> {
  switch (method) {
    case "delete":
      return request.delete(...(args as Parameters<APIRequestContext["delete"]>));
    case "fetch":
      return request.fetch(...(args as Parameters<APIRequestContext["fetch"]>));
    case "get":
      return request.get(...(args as Parameters<APIRequestContext["get"]>));
    case "head":
      return request.head(...(args as Parameters<APIRequestContext["head"]>));
    case "patch":
      return request.patch(...(args as Parameters<APIRequestContext["patch"]>));
    case "post":
      return request.post(...(args as Parameters<APIRequestContext["post"]>));
    case "put":
      return request.put(...(args as Parameters<APIRequestContext["put"]>));
  }
}

async function syncResponseCookies(
  context: BrowserContext,
  response: APIResponse,
  request: APIRequestContext,
) {
  const setCookies = response
    .headersArray()
    .filter(({ name }) => name.toLowerCase() === "set-cookie")
    .map(({ value }) => value);
  for (const header of setCookies) {
    const [pair, ...attributes] = header.split(";");
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    const name = pair.slice(0, separator).trim();
    const values = new Map(
      attributes.map((attribute) => {
        const index = attribute.indexOf("=");
        const key = attribute.slice(0, index < 0 ? undefined : index).trim();
        const value = index < 0 ? "" : attribute.slice(index + 1).trim();
        return [key.toLowerCase(), value];
      }),
    );
    const maxAge = values.get("max-age");
    const expired =
      (maxAge !== undefined && /^-?\d+$/.test(maxAge) && Number(maxAge) <= 0) ||
      (values.has("expires") && Date.parse(values.get("expires")!) <= Date.now());
    if (expired) {
      await context.clearCookies({
        name,
        ...(values.has("domain") ? { domain: values.get("domain")! } : {}),
        ...(values.has("path") ? { path: values.get("path")! } : {}),
      });
    }
  }
  if (!setCookies.length) return;
  const changed = new Set(
    setCookies.map((header) => header.slice(0, header.indexOf("=")).trim()),
  );
  const state = await request.storageState({ indexedDB: false });
  await context.addCookies(state.cookies.filter(({ name }) => changed.has(name)));
}

/** Install before creating pages. The context must also use the fixture proxy. */
export async function installFleetBrowserBoundary(
  context: BrowserContext,
  client: FleetClient,
) {
  const appUrl = client.connection.appUrl;
  const originalRequest = context.request as APIRequestContext | undefined;
  const requestContexts = new Set<APIRequestContext>();
  const active = new Set<Promise<unknown>>();
  const failures: unknown[] = [];
  let draining = false;
  const requestBoundary =
    originalRequest &&
    new Proxy(originalRequest, {
      get(target, property, receiver) {
        if (
          typeof property !== "string" ||
          !requestMethods.has(property as RequestMethod)
        ) {
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function"
            ? (...args: unknown[]): unknown =>
                Reflect.apply(value, target, args) as unknown
            : value;
        }
        const initialMethod = property as RequestMethod;
        return async (...initialArgs: unknown[]): Promise<APIResponse> => {
          if (draining) throw new Error("[fleet-e2e] request boundary is draining");
          const work = (async () => {
            const raw = initialArgs[0];
            const url =
              typeof raw === "string" || raw instanceof URL
                ? new URL(String(raw), appUrl)
                : undefined;
            if (!url)
              throw new Error("[fleet-e2e] context.request requires a URL string or URL");
            const owned = url.origin === appUrl;
            // URL.hostname keeps brackets around IPv6 literals.
            const hostname = url.hostname.replace(/^\[|\]$/g, "");
            if (
              !owned &&
              ["localhost", "127.0.0.1", "::1", "::ffff:7f00:1"].includes(hostname)
            ) {
              await client.violation("browser-proxy", url.href);
              throw new Error("[fleet-e2e] refused unowned loopback request");
            }
            const isolated = await playwrightRequest.newContext({
              storageState: await context.storageState(),
              ...(owned
                ? {}
                : {
                    proxy: {
                      server: client.connection.url,
                      bypass: "<-loopback>",
                    },
                  }),
            });
            requestContexts.add(isolated);
            try {
              const options = { ...((initialArgs[1] ?? {}) as Record<string, unknown>) };
              const maxRedirects =
                typeof options.maxRedirects === "number" ? options.maxRedirects : 20;
              const failOnStatusCode = options.failOnStatusCode === true;
              delete options.maxRedirects;
              delete options.failOnStatusCode;
              let method = initialMethod;
              let httpMethod = requestHttpMethod(initialMethod, options);
              let currentUrl: URL = url;
              for (let redirects = 0; redirects <= maxRedirects; redirects++) {
                const response = await invokeRequest(isolated, method, [
                  currentUrl.href,
                  {
                    ...options,
                    ...(method === "fetch" ? { method: httpMethod } : {}),
                    maxRedirects: 0,
                    failOnStatusCode: false,
                  },
                ]);
                await syncResponseCookies(context, response, isolated);
                const location = response.headers().location;
                const isRedirect =
                  !!location && response.status() >= 300 && response.status() < 400;
                if (!isRedirect || maxRedirects === 0) {
                  if (
                    failOnStatusCode &&
                    (response.status() < 200 || response.status() >= 400)
                  )
                    throw new Error(
                      `[fleet-e2e] ${httpMethod} ${currentUrl.href}: unexpected HTTP ${response.status()}`,
                    );
                  return response;
                }
                if (redirects === maxRedirects)
                  throw new Error("[fleet-e2e] API redirect limit exceeded");
                const targetUrl = new URL(location, currentUrl);
                if (targetUrl.origin !== appUrl) {
                  await client.violation("browser-redirect", targetUrl.href);
                  throw new Error("[fleet-e2e] refused off-origin API redirect");
                }
                delete options.params;
                if (
                  response.status() === 303 ||
                  ((response.status() === 301 || response.status() === 302) &&
                    httpMethod === "POST")
                ) {
                  if (httpMethod !== "HEAD") {
                    httpMethod = "GET";
                    method = "get";
                  }
                  delete options.data;
                  delete options.form;
                  delete options.multipart;
                  if (options.headers && typeof options.headers === "object") {
                    options.headers = Object.fromEntries(
                      Object.entries(options.headers).filter(
                        ([name]) =>
                          !["content-length", "content-type"].includes(
                            name.toLowerCase(),
                          ),
                      ),
                    );
                  }
                } else if (method !== "fetch") {
                  method = "fetch";
                }
                currentUrl = targetUrl;
              }
              throw new Error("[fleet-e2e] API redirect limit exceeded");
            } catch (error) {
              requestContexts.delete(isolated);
              try {
                await isolated.dispose();
              } catch (disposeError) {
                throw new AggregateError(
                  [error, disposeError],
                  "[fleet-e2e] request and disposal failed",
                );
              }
              throw error;
            }
          })();
          active.add(work);
          try {
            return await work;
          } finally {
            active.delete(work);
          }
        };
      },
    });
  if (requestBoundary)
    Object.defineProperty(context, "request", { value: requestBoundary });
  const handle = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === appUrl) {
      if (draining) {
        await route.abort();
        return;
      }
      // Routing alone doesn't cover redirects. Inspect without following, then
      // fulfill the ORIGINAL app response (including real action POST bodies).
      const response = await route.fetch({ maxRedirects: 0, timeout: 0 });
      const location = response.headers().location;
      if (location) {
        const target = new URL(location, url);
        if (target.origin !== appUrl) {
          if (
            request.method() === "GET" &&
            request.isNavigationRequest() &&
            target.origin === "https://login.eveonline.com" &&
            target.pathname === "/v2/oauth/authorize"
          ) {
            // Playwright 1.62 does not route a redirect's subsequent request.
            // A fresh navigation re-enters the picker boundary at the real EVE
            // URL. Keep the actual initiation response's cookies/state; never
            // replace action POSTs or callback responses with canned results.
            const headers: Record<string, string> = {
              ...response.headers(),
              "content-type": "text/html",
            };
            delete headers.location;
            await route.fulfill({
              response,
              status: 200,
              headers,
              body: `<!doctype html><meta http-equiv="refresh" content="0;url=${escapeHtml(target.href)}">`,
            });
            return;
          }
          await client.violation("browser-redirect", target.href);
          await route.abort();
          return;
        }
      }
      await route.fulfill({ response });
      return;
    }
    if (
      request.method() === "GET" &&
      request.isNavigationRequest() &&
      url.origin === "https://login.eveonline.com" &&
      url.pathname === "/v2/oauth/authorize"
    ) {
      const choices = await client.picker();
      const links = await Promise.all(
        choices.map(async (ch) => {
          const { callback } = await client.authorize(url.href, ch.id);
          return `<li><a href="${escapeHtml(callback)}">Use ${escapeHtml(ch.name)}</a></li>`;
        }),
      );
      const cancel = new URL("/auth/eve/callback", appUrl);
      cancel.searchParams.set("state", url.searchParams.get("state") ?? "");
      cancel.searchParams.set("error", "access_denied");
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en"><title>Synthetic EVE picker</title><h1>Synthetic EVE picker</h1><ul>${links.join("")}</ul><a href="${escapeHtml(cancel.href)}">Cancel authorization</a></html>`,
      });
      return;
    }
    if (
      request.method() === "GET" &&
      url.origin === "https://images.evetech.net" &&
      /^\/characters\/\d+\/portrait$/.test(url.pathname) &&
      [...url.searchParams.keys()].every((key) => key === "size")
    ) {
      await route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#555"/></svg>',
      });
      return;
    }
    await client.violation("browser-http", request.url());
    await route.abort();
  };
  await context.route("**/*", async (route) => {
    const work = handle(route);
    active.add(work);
    try {
      await work;
    } finally {
      active.delete(work);
    }
  });
  await context.routeWebSocket("**/*", (socket) => {
    const url = new URL(socket.url());
    if (
      url.origin === appUrl.replace(/^http/, "ws") &&
      ["/_next/hmr", "/_next/webpack-hmr"].includes(url.pathname)
    ) {
      socket.connectToServer();
      return;
    }
    // A failed ledger write must fail teardown too, even after this work has
    // settled. Still close the denied socket on rejection or channel timeout.
    const work = client
      .violation("browser-websocket", socket.url())
      .catch((error: unknown) => {
        failures.push(error);
      })
      .then(() => socket.close())
      .catch((error: unknown) => {
        failures.push(error);
      });
    active.add(work);
    void work.then(() => {
      active.delete(work);
    });
  });
  // Keep interception installed while draining: unrouteAll can release newly
  // queued requests while earlier route.fetch responses are still being fulfilled.
  return async () => {
    draining = true;
    const settled = await Promise.allSettled(active);
    const cleanup = await Promise.allSettled(
      [...requestContexts].map(async (request) => request.dispose()),
    );
    requestContexts.clear();
    const cleanupFailures = [...settled, ...cleanup]
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map(({ reason }) => reason as unknown);
    if (failures.length || cleanupFailures.length)
      throw new AggregateError(
        [...failures, ...cleanupFailures],
        "[fleet-e2e] browser boundary failed",
      );
  };
}

async function ownedClient() {
  if (!FLEET_INTEGRATIONS)
    throw new Error("[fleet-e2e] use test:e2e:fleet, not the dry-run profile");
  const connection = JSON.parse(
    readFileSync(FLEET_CONNECTION_FILE, "utf8"),
  ) as FixtureConnection;
  if (connection.worktree !== WORKTREE_ROOT || connection.appUrl !== BASE_URL)
    throw new Error("[fleet-e2e] stale/foreign fixture descriptor");
  const client = fleetClient(connection);
  const health = await client.health();
  if (health.worktree !== WORKTREE_ROOT || health.appUrl !== BASE_URL)
    throw new Error("[fleet-e2e] fixture identity mismatch");
  return client;
}

/** Task 4 imports this test, not @playwright/test: denial checks are automatic. */
export const test = base.extend<{ fleet: FleetClient }>({
  contextOptions: async ({ contextOptions }, use) => {
    const client = await ownedClient();
    await use({
      ...contextOptions,
      serviceWorkers: "block",
      // Browser requests are denied at the route boundary, so loopback may
      // bypass the fixture proxy and avoid the reset-prone CONNECT hop. The
      // APIRequestContext wrapper above refuses unowned loopback before I/O
      // and checks every redirect without relying on hostname-only bypass.
      proxy: {
        server: client.connection.url,
        bypass: "localhost,127.0.0.1",
      },
    });
  },
  fleet: [
    async ({ context }, use) => {
      const client = await ownedClient();
      await client.reset();
      const drain = await installFleetBrowserBoundary(context, client);
      try {
        await use(client);
      } finally {
        // Close only after fetched responses settle; otherwise close disposes
        // their storage while a routing handler is still trying to fulfill it.
        try {
          await drain();
        } finally {
          await context.close();
        }
        await drain();
        await client.assertClean();
      }
    },
    { auto: true },
  ],
});
export { expect };
