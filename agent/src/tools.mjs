// Tool schemas, provider-neutral. providers.mjs adapts them to each API.

const obj = (properties = {}, required = []) => ({ type: 'object', properties, required });

export const TOOLS = [
  {
    name: 'navigate',
    description:
      'Load a URL in the browser. Only http(s) URLs. Going to a different site than the target asks the user for approval.',
    parameters: obj({ url: { type: 'string', description: 'Absolute or relative URL.' } }, ['url']),
  },
  {
    name: 'click',
    description:
      'Click an element by its ref (a number from read_dom or get_links, e.g. "12"). Refs go stale when the page changes; if you get a stale-ref error, call read_dom again.',
    parameters: obj({ ref: { type: 'string', description: 'Element ref, e.g. "12".' } }, ['ref']),
  },
  {
    name: 'type',
    description:
      'Fill a text field (replacing its value) identified by ref. Set submit=true to press Enter afterwards.',
    parameters: obj(
      {
        ref: { type: 'string', description: 'Element ref of the input.' },
        text: { type: 'string', description: 'Text to enter.' },
        submit: { type: 'boolean', description: 'Press Enter after typing. Default false.' },
      },
      ['ref', 'text'],
    ),
  },
  {
    name: 'scroll',
    description: 'Scroll the page vertically.',
    parameters: obj(
      {
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'integer', description: 'Pixels. Default 600.' },
      },
      ['direction'],
    ),
  },
  {
    name: 'read_dom',
    description:
      'Return a compact text snapshot of the current page: URL, title, the text currently in the viewport, and interactive elements with refs (in-view ones first). Custom controls built from div/span show up as role \"clickable\"; repeated ones such as \"Đ\"/\"S\" carry an \"in:\" hint with the text they belong to. Call this before clicking or typing.',
    parameters: obj({
      max_tokens: { type: 'integer', description: 'Approximate size budget. Default 3000, max 12000.' },
      deep: {
        type: 'boolean',
        description:
          'Also ask the browser which elements have JavaScript click handlers. Slower; use it when controls you expect to see are missing. Default false.',
      },
    }),
  },
  {
    name: 'get_links',
    description:
      'List links on the current page with refs, marking each as new (not visited yet) or visited. Best tool for exploring a site. By default returns only new links on the target site.',
    parameters: obj({
      new_only: { type: 'boolean', description: 'Only links not visited yet. Default true.' },
      include_external: { type: 'boolean', description: 'Include links to other sites. Default false.' },
    }),
  },
  { name: 'go_back', description: 'Go back one page in the browser history.', parameters: obj() },
  {
    name: 'wait',
    description: 'Pause, e.g. for a page to finish loading. Max 15000 ms.',
    parameters: obj({ ms: { type: 'integer', description: 'Milliseconds to wait.' } }, ['ms']),
  },
  {
    name: 'done',
    description:
      'Finish the current request. Call this when the task is complete or you cannot make further progress.',
    parameters: obj({ result: { type: 'string', description: 'Short summary of what you did and found.' } }, ['result']),
  },
];
