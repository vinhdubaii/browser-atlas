// Scripted stand-in for an LLM, used only by agent/test/run.mjs.
// The user prompt selects a behaviour; the tool results drive the next call.

let n = 0;
const call = (name, args = {}) => ({ id: `m${++n}`, name, args });
const home = () => `http://127.0.0.1:${process.env.TEST_SITE_PORT}/`;

/** Tool results produced since the latest user message, oldest first. */
function resultsSinceUser(history) {
  const out = [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user') break;
    if (history[i].role === 'tool') out.unshift(...history[i].results);
  }
  return out;
}
const lastUser = (history) => [...history].reverse().find((m) => m.role === 'user')?.text ?? '';

/** Ref of the first ELEMENT line ("[12] ...") matching the pattern. */
const refFor = (content, pattern) =>
  String(content).split('\n').filter((l) => /^\[\d+\] /.test(l)).find((l) => pattern.test(l))?.match(/^\[(\d+)\]/)?.[1];

export function createMockProvider() {
  return {
    async generate({ history }) {
      const prompt = lastUser(history);
      const res = resultsSinceUser(history);
      const k = res.length;
      const last = res.at(-1);
      const turn = (...toolCalls) => ({ text: '', toolCalls });
      const t = (name, args) => ({ text: '', toolCalls: [call(name, args)] });
      const done = (result) => t('done', { result });

      switch (prompt) {
        case 'crawl': {
          if (!last || last.name !== 'get_links') return t('get_links');
          const ref = refFor(last.content, /\(new\)/);
          if (ref) return t('click', { ref });
          const page = last.content.match(/^Page: (.*)$/m)?.[1];
          return page === home() ? done('crawl complete') : t('navigate', { url: home() }); // backtrack
        }
        case 'delete':
          if (k === 0) return t('navigate', { url: home() });
          if (k === 1) return t('read_dom');
          if (k === 2) return t('click', { ref: refFor(res[1].content, /button "Delete account"/) });
          return done(`finished after: ${last.content.slice(0, 60)}`);
        case 'offsite':
          return k === 0 ? t('navigate', { url: `http://localhost:${process.env.TEST_SITE_PORT}/a` }) : done(last.content.slice(0, 80));
        case 'badscheme':
          return k === 0 ? t('navigate', { url: 'file:///etc/passwd' }) : done(last.content.slice(0, 80));
        case 'wait':
          return k === 0 ? t('wait', { ms: 8000 }) : done('waited');
        case 'loop':
          return t('get_links', { new_only: false });
        case 'stale':
          if (k === 0) return t('navigate', { url: home() });
          if (k === 1) return t('read_dom');
          if (k === 2) return t('navigate', { url: `${home()}b` });
          if (k === 3) return t('click', { ref: refFor(res[1].content, /link "Page A"/) });
          return done(last.content.slice(0, 120));
        case 'search':
          if (k === 0) return t('navigate', { url: home() });
          if (k === 1) return t('read_dom');
          if (k === 2) return t('type', { ref: refFor(res[1].content, /textbox "Search"/), text: 'hello', submit: true });
          return done(last.content.slice(0, 120));
        case 'quiz': {
          // row b, answer Đ: found through the "in:" context, not by position
          if (k === 0) return t('navigate', { url: `${home()}quiz` });
          if (k === 1) return t('read_dom');
          if (k === 2) return t('click', { ref: refFor(res[1].content, /clickable "Đ".*in: "b\)/) });
          if (k === 3) return t('click', { ref: refFor(res[1].content, /clickable "S".*in: "d\)/) });
          return done('quiz clicked');
        }
        case 'quiz-submit':
          if (k === 0) return t('navigate', { url: `${home()}quiz` });
          if (k === 1) return t('read_dom');
          if (k === 2) return t('click', { ref: refFor(res[1].content, /"Nộp bài"/) });
          return done(last.content.slice(0, 80));
        case 'deep':
          if (k === 0) return t('navigate', { url: `${home()}listener` });
          if (k === 1) return t('read_dom', { deep: true });
          if (k === 2) return t('click', { ref: refFor(res[1].content, /Mở rộng mục này/) });
          return done(last.content.slice(0, 160));
        case 'group':
          if (k === 0) return t('navigate', { url: `${home()}group` });
          if (k === 1) return t('read_dom');
          if (k === 2) return t('click', { ref: refFor(res[1].content, /"Hard"/) });
          return done(last.content.slice(0, 160));
        default:
          return { text: 'I do not know that test prompt.', toolCalls: [] };
      }
    },
  };
}
