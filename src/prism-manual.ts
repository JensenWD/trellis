// Must run before Prism loads: stops it from highlighting the page by itself
// (it otherwise scans the DOM for `language-*` classes on load).
const scope = globalThis as unknown as { Prism?: { manual?: boolean } };
scope.Prism = { ...scope.Prism, manual: true };

export {};
