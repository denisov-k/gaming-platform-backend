async function createHttpClient(server) {
  await new Promise((resolve) => server.listen(0, resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});

    if (options.json !== undefined) {
      headers.set('content-type', 'application/json');
    }

    if (options.cookie) {
      headers.set('cookie', options.cookie);
    }

    const response = await fetch(`${baseUrl}${path}`, {
      method: options.method || 'GET',
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : undefined,
      redirect: 'manual',
    });

    const text = await response.text();
    let body = text;

    if (text) {
      try {
        body = JSON.parse(text);
      } catch (_error) {
        body = text;
      }
    }

    const setCookie = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];

    return {
      status: response.status,
      body,
      headers: response.headers,
      cookies: setCookie,
    };
  }

  return {
    baseUrl,
    request,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    }),
  };
}

function extractSessionCookie(cookies) {
  return cookies.find((cookie) => cookie.startsWith('session='))?.split(';')[0] || '';
}

module.exports = {
  createHttpClient,
  extractSessionCookie
};
