// The id factory (src/core/id.ts) looks for a random source as soon as it is loaded, and QuickJS has
// none. The reader makes no ids: this one only lets it load, and throws if it is ever asked.

Object.assign(globalThis, {
  crypto: {
    getRandomValues() {
      throw new Error('the reader makes no ids');
    },
  },
});
