// Tiny local site for the agent tests. Not shipped.
import http from 'node:http';

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;


// A quiz page built the way kythithpt.com is: span "buttons", handlers added with
// addEventListener (no onclick attribute), identical Đ/S labels on every row, and a long
// navigation block above so a naive DOM-order snapshot runs out of budget before the rows.
const quizPage = () => {
  const nav = Array.from({ length: 160 }, (_, i) => `<a href="/de-thi/mon-vat-ly-theo-chuong-trinh-lop-10-11-va-hoc-ky-1-lop-12-on-luyen-dung-sai-de-${i}.html">Menu ${i}</a>`).join(' ');
  const stmts = [
    'a) Muốn xảy ra cộng hưởng, tần số ngoại lực phải bằng 19 Hz.',
    'b) Biên độ dao động cưỡng bức phụ thuộc độ chênh giữa tần số ngoại lực và tần số riêng của hệ.',
    'c) Hệ có chu kì riêng 1,2 s thì cộng hưởng ở tần số 0,83 Hz.',
    'd) Trong dao động cưỡng bức ổn định, biên độ không đổi theo thời gian.',
  ];
  const rows = stmts.map((t, i) => `
    <div class="row" data-k="${'abcd'[i]}"><div class="stmt"><span>${t.slice(0, t.indexOf(' ', 40))}</span><span class="m">${t.slice(t.indexOf(' ', 40))}</span></div>
      <div class="opts"><span class="opt" style="cursor:pointer">Đ</span><span class="opt" style="cursor:pointer">S</span></div></div>`).join('');
  return `<style>
      nav a{display:block}
      .row{display:flex;justify-content:space-between;align-items:center;padding:14px 0;border-bottom:1px solid #ddd}
      .opt{display:inline-block;width:50px;height:40px;line-height:40px;text-align:center;border:1px solid #888;margin-left:8px;background:#fff;color:#111}
      .opt.on{background:rgb(26,115,232);color:#fff}
      .opt:hover{outline:1px solid #aaa}
    </style>
    <nav>${nav}</nav>
    <h2>Câu 2. Một hệ dao động có tần số riêng 2 Hz chịu ngoại lực cưỡng bức</h2>
    ${rows}
    <button id="submit">Nộp bài</button>
    <script>
      // delegated, like React: one listener on the container, no per-element handlers
      document.addEventListener('click', (e) => {
        const o = e.target.closest('.opt'); if (!o) return;
        const row = o.closest('.row');
        row.querySelectorAll('.opt').forEach((x) => x.classList.remove('on'));
        o.classList.add('on');
        fetch('/hit?x=' + encodeURIComponent('quiz-' + row.dataset.k + '-' + o.textContent));
      });
      document.getElementById('submit').addEventListener('click', () => fetch('/hit?x=submit-exam'));
    </script>`;
};

// Controls with NO pointer cursor and a direct listener: only the CDP listener probe finds these.
const listenerPage = () => `
  <div id="plain" style="padding:8px;border:1px solid #999;width:200px">Mở rộng mục này</div>
  <p id="status">closed</p>
  <script>
    document.getElementById('plain').addEventListener('click', () => {
      document.getElementById('status').textContent = 'opened';
      fetch('/hit?x=listener-opened');
    });
  </script>`;

// A segmented control whose container carries the pointer cursor (button group pattern).
const groupPage = () => `
  <div id="seg" style="cursor:pointer;display:inline-flex;gap:6px">
    <span class="seg-i" style="border:1px solid #888;padding:6px 12px">Easy</span>
    <span class="seg-i" style="border:1px solid #888;padding:6px 12px">Hard</span>
  </div>
  <script>
    document.getElementById('seg').addEventListener('click', (e) => {
      const i = e.target.closest('.seg-i'); if (i) fetch('/hit?x=seg-' + i.textContent);
    });
  </script>`;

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
      case '/quiz': return send(page('Quiz', quizPage()));
      case '/listener': return send(page('Listener', listenerPage()));
      case '/group': return send(page('Group', groupPage()));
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
