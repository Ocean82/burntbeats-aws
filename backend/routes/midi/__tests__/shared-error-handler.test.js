// @ts-check
import test from "node:test";
import assert from "node:assert/strict";

import { handleMidiProxyError } from "../shared.js";

test("handleMidiProxyError handles unmetered MIDI routes without throwing", async () => {
  const response = createJsonResponse();

  await handleMidiProxyError(
    new Error("connect ECONNREFUSED 127.0.0.1:5002"),
    response,
    "[POST /api/midi/analyze]",
  );

  assert.equal(response.statusCode, 502);
  assert.deepEqual(response.body, {
    error: "MIDI service unavailable (ensure midi_service runs on port 5002)",
  });
});

function createJsonResponse() {
  return {
    statusCode: null,
    body: null,
    headers: {},
    set(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}
