// A fetch for the tests. Each https origin of a sign in server goes to its stand-in on this machine, and every other address is refused,
// so that no test can reach a real server. It plays the part of the name and of TLS; the requests themselves are real HTTP.
export function routedFetch(routes: Record<string, string>): typeof fetch {
  const routed = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const target = routes[url.origin];
    if (target === undefined) throw new TypeError("fetch failed", { cause: new Error(`no route in this test for ${url.origin}`) });
    return fetch(new URL(`${url.pathname}${url.search}`, target), init);
  };
  return routed as typeof fetch;
}
