// Tiny local site for the agent tests. Not shipped.
import http from 'node:http';

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

export function startSite() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (html, type = 'text/html') => { res.writeHead(200, { 'content-type': type }); res.end(html); };
    const port = server.address().port;
    switch (url.pathname) {
      case '/':
        return send(page('Home', `
          <p>Welcome to the test site.</p>
          <nav>
            <a href="/a">Page A</a> <a href="/b">Page B</a>
            <a href="/blank" target="_blank">Opens in new tab</a>
            <a href="http://localhost:${port}/">Other host</a>
            <a href="mailto:test@example.com">Mail us</a>
          </nav>
          <form action="/search" method="get"><input name="q" placeholder="Search"><button type="submit">Go</button></form>
          <button onclick="fetch('/hit?x=delete')">Delete account</button>`));
      case '/a': return send(page('Page A', '<a href="/">Home</a> <a href="/a1">A one</a> <a href="/b">Page B</a>'));
      case '/a1': return send(page('Page A1', '<a href="/a">Back to A</a> <a href="/c">Page C</a>'));
      case '/b': return send(page('Page B', '<a href="/">Home</a> <a href="/c">Page C</a>'));
      case '/c': return send(page('Page C', '<a href="/">Home</a><p>The end of the chain.</p>'));
      case '/blank': return send(page('Blank target', '<a href="/">Home</a>'));
      case '/search': return send(page(`Results for ${url.searchParams.get('q') ?? ''}`, '<a href="/">Home</a>'));
      case '/hit': hits.push(url.searchParams.get('x')); return send('ok', 'text/plain');
      default: res.writeHead(404); return res.end('not found');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      hits,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}
