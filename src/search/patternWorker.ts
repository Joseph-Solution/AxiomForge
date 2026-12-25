// Matches a pattern off the page's own thread: some patterns take forever on some text, and only a
// worker can be stopped (patternMatcher.ts).

import { matchPattern, type PatternReply, type PatternRequest } from './pattern';

const reply = (message: PatternReply) => self.postMessage(message);

self.onmessage = (event: MessageEvent<PatternRequest>) => {
  const request = event.data; // unpacks the texts, which takes a while for a large graph: before the time limit starts
  reply({ started: true });
  try {
    reply({ ids: matchPattern(request) });
  } catch (error) {
    reply({ error: error instanceof Error ? error.message : String(error) });
  }
};
