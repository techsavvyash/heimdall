import { Agent, request } from "node:http";
import { Readable } from "node:stream";
import { boundedResponse } from "./cancellation.js";

// An explicit direct agent keeps the preshared key off environment proxies.
const privateAgent = new Agent({ keepAlive: true, maxFreeSockets: 16, timeout: 5_000 });

export function openFGAHTTP(
  url: string,
  init: { method?: string; headers: HeadersInit; signal: AbortSignal; body?: string },
  privateHttp: boolean,
): Promise<Response> {
  if (!privateHttp)
    return boundedResponse(
      (signal) => fetch(url, { ...init, signal, redirect: "error" }),
      init.signal,
    );
  return new Promise((resolve, reject) => {
    const call = request(
      url,
      {
        agent: privateAgent,
        method: init.method,
        signal: init.signal,
        headers: Object.fromEntries(new Headers(init.headers)),
      },
      (response) => {
        try {
          const status = response.statusCode ?? 502;
          const headers = new Headers();
          for (let i = 0; i < response.rawHeaders.length; i += 2)
            headers.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
          if (status === 204 || status === 205 || status === 304) {
            response.resume();
            resolve(new Response(null, { status, headers }));
          } else {
            const stream = Readable.toWeb(response) as ReadableStream<Uint8Array>;
            resolve(new Response(stream, { status, headers }));
          }
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    call.once("error", reject);
    call.end(init.body);
  });
}
