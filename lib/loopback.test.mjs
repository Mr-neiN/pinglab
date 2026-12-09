/**
 * The loopback helper draws another port when the OS refuses one.
 *
 * Windows reserves port ranges, so a number the OS just handed out for one socket can be one it
 * refuses for the next with EACCES. A healthy machine almost never takes that path, so these
 * checks put stand-ins in place of the sockets the helper draws: the first one refuses with
 * EACCES, and the helper must draw the next one instead of failing the suite. The last check
 * refuses every draw and reads back the bound and the sentence, which names what it wanted.
 */
import assert from "node:assert/strict";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import net from "node:net";

import { freePort, listenPair } from "./loopback.mjs";

/** The error a reserved port gives: code EACCES, and a message the OS would write. */
function refusedError() {
  return Object.assign(new Error("listen EACCES: permission denied 127.0.0.1:0"), { code: "EACCES" });
}

/** A socket or server that always refuses to bind, and records that it was closed after. */
class Reserved extends EventEmitter {
  constructor() {
    super();
    this.binds = 0;
    this.closed = false;
  }

  listen() {
    this.binds += 1;
    setImmediate(() => this.emit("error", refusedError()));
  }

  bind() {
    this.listen();
  }

  close(callback) {
    this.closed = true;
    if (callback) setImmediate(callback);
  }
}

/** Run `body` with `net.createServer` replaced by `make`, and put the real one back after. */
async function withServers(make, body) {
  const real = net.createServer;
  net.createServer = make;
  try {
    return await body();
  } finally {
    net.createServer = real;
  }
}

console.log("loopback draws");

// The first draw is refused, the second must be a real bind: the suite keeps running.
{
  const draws = [];
  const real = net.createServer;
  let port;
  try {
    port = await withServers(
      (...args) => {
        const server = draws.length === 0 ? new Reserved() : real.apply(net, args);
        draws.push(server);
        return server;
      },
      () => freePort(),
    );
  } catch (error) {
    assert.fail(`the helper must draw again after an EACCES draw, but it gave up: ${error.message}`);
  }

  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, `the second draw gave a port: ${port}`);
  assert.equal(draws.length, 2, `one refused draw, then one accepted: ${draws.length}`);
  assert.equal(draws[0].binds, 1, "the refused draw tried to listen once");
  assert.ok(draws[0].closed, "the refused socket was closed before the next draw");
  console.log(`  EACCES      first draw refused, second draw bound port ${port}`);
}

// Every draw refused: stop at five, and say which shape and which code failed.
{
  const draws = [];
  await assert.rejects(
    () =>
      withServers(
        () => {
          const server = new Reserved();
          draws.push(server);
          return server;
        },
        () => freePort(),
      ),
    (error) => {
      assert.equal(
        error.message,
        "no loopback port accepted a lone TCP listener after 5 draws (EACCES)",
        `the sentence names the shape and the code: ${error.message}`,
      );
      return true;
    },
  );

  assert.equal(draws.length, 5, `it draws five times and no more: ${draws.length}`);
  assert.ok(draws.every((server) => server.binds === 1), "each draw tried exactly one bind");
  assert.ok(draws.every((server) => server.closed), "each refused socket was closed");
  console.log(`  bounded     ${draws.length} draws, then: no loopback port accepted a lone TCP listener (EACCES)`);
}

// The same bound for the two-socket shape, and its sentence names both sockets.
{
  const servers = [];
  const sockets = [];
  const realSocket = dgram.createSocket;
  dgram.createSocket = () => {
    const socket = new Reserved();
    sockets.push(socket);
    return socket;
  };

  try {
    await assert.rejects(
      () =>
        withServers(
          () => {
            const server = new Reserved();
            servers.push(server);
            return server;
          },
          () => listenPair({ echo: true }),
        ),
      (error) => {
        assert.equal(
          error.message,
          "no loopback port accepted both a TCP listener and a UDP socket after 5 draws (EACCES)",
          `the sentence names the shape and the code: ${error.message}`,
        );
        return true;
      },
    );
  } finally {
    dgram.createSocket = realSocket;
  }

  assert.equal(sockets.length, 5, `the UDP socket is drawn five times: ${sockets.length}`);
  assert.equal(servers.length, 5, `the TCP listener is drawn five times: ${servers.length}`);
  assert.ok(sockets.every((socket) => socket.closed), "each refused UDP socket was closed");
  assert.ok(servers.every((server) => server.closed), "each refused TCP listener was closed");
  console.log(`  pair        ${sockets.length} UDP and ${servers.length} TCP draws, then the pair sentence`);
}

console.log("\nall loopback checks passed");
