import { describe, expect, test } from "bun:test";
import { AgentMessageType, frame, identitiesAnswer, parsePublicKeyLine, parseRequest, sameBytes, signResponse, sshString, takeMessages } from "./protocol";

/** The agent's messages, whole and cut anywhere, as any program that can open the socket may write them. */

const keyBlob = Uint8Array.of(1, 2, 3);
const data = Uint8Array.of(9, 8, 7, 6);
const signRequest = Uint8Array.of(AgentMessageType.SignRequest, ...sshString(keyBlob), ...sshString(data), 0, 0, 1, 2);

describe("one message", () => {
  test("asks for the keys, whatever follows", () => {
    expect(parseRequest(Uint8Array.of(11))).toEqual({ _tag: "RequestIdentities" });
    expect(parseRequest(Uint8Array.of(11, 1, 2))).toEqual({ _tag: "RequestIdentities" });
  });

  test("asks for a signature by a key, with flags", () => {
    expect(parseRequest(signRequest)).toEqual({ _tag: "SignRequest", keyBlob, data, flags: 258 });
    expect(parseRequest(Uint8Array.of(...signRequest, 5, 5))).toEqual({ _tag: "SignRequest", keyBlob, data, flags: 258 });
    expect(parseRequest(Uint8Array.of(13, ...sshString(new Uint8Array(0)), ...sshString(new Uint8Array(0)), 0, 0, 0, 0))).toEqual({
      _tag: "SignRequest",
      keyBlob: new Uint8Array(0),
      data: new Uint8Array(0),
      flags: 0,
    });
  });

  test("read out of the middle of what was received asks the same", () => {
    const received = Uint8Array.of(7, 7, ...signRequest, 7);
    expect(parseRequest(received.subarray(2, 2 + signRequest.length))).toEqual({ _tag: "SignRequest", keyBlob, data, flags: 258 });
  });

  test("cut anywhere, or claiming to be longer than it is, asks for nothing", () => {
    for (let length = 0; length < signRequest.length; length += 1) {
      expect({ length, asks: parseRequest(signRequest.subarray(0, length))._tag }).toEqual({ length, asks: "Unsupported" });
    }
    expect(parseRequest(Uint8Array.of(13, 255, 255, 255, 255, 1, 2, 3, 4, 5, 6, 7, 8))._tag).toBe("Unsupported");
  });

  test("of any other type asks for nothing", () => {
    for (let type = 0; type < 256; type += 1) {
      if (type !== 11 && type !== 13) expect(parseRequest(Uint8Array.of(type, ...signRequest.subarray(1)))._tag).toBe("Unsupported");
    }
  });
});

test("messages are taken off what was received once they are whole, and the rest waits", () => {
  const first = Uint8Array.of(11);
  const all = Uint8Array.of(...frame(first), ...frame(signRequest));
  for (let length = 0; length <= all.length; length += 1) {
    const { messages, rest } = takeMessages(all.subarray(0, length));
    const whole = length < 5 ? [] : length < all.length ? [first] : [first, signRequest];
    expect(messages).toEqual(whole);
    expect(rest).toEqual(
      all.slice(
        whole.reduce((total, message) => total + 4 + message.length, 0),
        length,
      ),
    );
  }
});

test("bytes are the same only when every one of them is", () => {
  expect(sameBytes(keyBlob, Uint8Array.of(1, 2, 3))).toBe(true);
  expect(sameBytes(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  for (const other of [[], [1, 2], [1, 2, 4], [0, 2, 3], [1, 2, 3, 0]]) {
    expect(sameBytes(keyBlob, Uint8Array.from(other))).toBe(false);
    expect(sameBytes(Uint8Array.from(other), keyBlob)).toBe(false);
  }
});

test("answers are written as the agent protocol has them", () => {
  expect(signResponse(Uint8Array.of(4, 5))).toEqual(Uint8Array.of(14, 0, 0, 0, 2, 4, 5));
  expect(identitiesAnswer([])).toEqual(Uint8Array.of(12, 0, 0, 0, 0));
  expect(identitiesAnswer([{ keyBlob, comment: "a" }])).toEqual(Uint8Array.of(12, 0, 0, 0, 1, 0, 0, 0, 3, 1, 2, 3, 0, 0, 0, 1, 97));
});

test("a public key line is its key and its comment", () => {
  expect(parsePublicKeyLine("ssh-ed25519 AQID jive.sh key\n")).toEqual({ keyBlob, comment: "jive.sh key" });
  expect(parsePublicKeyLine("ssh-ed25519 AQID")).toEqual({ keyBlob, comment: "" });
  expect(parsePublicKeyLine("")).toEqual({ keyBlob: new Uint8Array(0), comment: "" });
});
