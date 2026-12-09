/**
 * Loopback ports for the suites, drawn until the OS accepts them.
 *
 * Windows reserves port ranges (Hyper-V and others), so the number the OS just handed out for one
 * socket can be one it refuses for the next with EACCES - which is how a suite failed at random on
 * a machine where nothing was wrong. Every shape below draws at most `ATTEMPTS` ports, closes what
 * it tried before drawing again, and names what it wanted if none was accepted.
 */
import dgram from "node:dgram";
import { once } from "node:events";
import net from "node:net";

const ATTEMPTS = 5;

/** Close a socket or server that may never have started listening. */
function closeQuietly(socket) {
  try {
    socket.close();
  } catch {}
}

/** Start listening on `socket`, rejecting on its error event instead of leaving it unhandled. */
function listening(socket, start) {
  const ready = once(socket, "listening");
  start();
  return ready;
}

/** Draw ports until `shape` accepts one: each attempt is built, awaited and closed on failure. */
async function drawn(shape, attempt) {
  let last;
  for (let tries = 0; tries < ATTEMPTS; tries += 1) {
    const tried = attempt();
    try {
      return await tried.ready();
    } catch (error) {
      last = error;
      tried.close();
    }
  }
  throw new Error(`no loopback port accepted ${shape} after ${ATTEMPTS} draws (${last?.code ?? last?.message})`);
}

/**
 * One loopback port where TCP handshakes are answered and UDP is bound on the same number,
 * echoing the datagram back when `echo` is set. A reserved range on either socket draws again.
 */
export function listenPair({ echo }) {
  return drawn("both a TCP listener and a UDP socket", () => {
    const udp = dgram.createSocket("udp4");
    const tcp = net.createServer((socket) => socket.end());
    return {
      async ready() {
        await listening(udp, () => udp.bind(0, "127.0.0.1"));
        const { port } = udp.address();
        await listening(tcp, () => tcp.listen(port, "127.0.0.1"));
        if (echo) udp.on("message", (message, from) => udp.send(message, from.port, from.address));
        return { udp, tcp, port };
      },
      close() {
        closeQuietly(tcp);
        closeQuietly(udp);
      },
    };
  });
}

/** A UDP socket bound on loopback, for a server that speaks a protocol. */
export function listenUdp() {
  return drawn("a UDP socket", () => {
    const udp = dgram.createSocket("udp4");
    return {
      async ready() {
        await listening(udp, () => udp.bind(0, "127.0.0.1"));
        return { udp, port: udp.address().port };
      },
      close: () => closeQuietly(udp),
    };
  });
}

/** A loopback port with nothing listening: bind a TCP probe, learn the number, hand it back. */
export function freePort() {
  return drawn("a lone TCP listener", () => {
    const probe = net.createServer();
    return {
      async ready() {
        await listening(probe, () => probe.listen(0, "127.0.0.1"));
        const { port } = probe.address();
        await new Promise((resolve) => probe.close(resolve));
        return port;
      },
      close: () => closeQuietly(probe),
    };
  });
}
