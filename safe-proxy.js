const dns = require('dns').promises;
const http = require('http');
const net = require('net');

// Scanned sites choose where our browsers go (links, redirects, scripts, DNS), so every browser connects through
// this proxy, which refuses addresses inside our own network.
const blocked = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, bits, 'ipv4');
// The last three can wrap a private IPv4 address
for (const [address, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16]]) {
  blocked.addSubnet(address, bits, 'ipv6');
}

const isPrivate = address => blocked.check(address, net.isIPv6(address) ? 'ipv6' : 'ipv4');

/** The address to connect to. Connecting to it, not the name, means a second DNS answer can't differ. */
async function resolvePublic(hostname) {
  const found = await dns.lookup(hostname.replace(/^\[|\]$/g, ''), { all: true });
  // Only for tests, which scan a local server
  if (process.env.ALLOW_PRIVATE_ADDRESSES !== '1' && found.some(({ address }) => isPrivate(address))) {
    throw new Error('This website is not publicly accessible');
  }
  return (found.find(({ family }) => family === 4) || found[0]).address;
}

const server = http.createServer(async (req, res) => {
  const fail = () => (res.headersSent ? res.destroy() : res.writeHead(502).end());
  try {
    const { hostname, port, pathname, search } = new URL(req.url);
    const { 'proxy-connection': _, ...headers } = req.headers;
    const host = await resolvePublic(hostname);
    const upstream = http.request({ host, port: port || 80, method: req.method, path: pathname + search, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.on('error', fail).pipe(res);
    });
    upstream.on('error', fail);
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  } catch {
    fail();
  }
});

server.on('connect', async (req, client, head) => {
  client.on('error', () => client.destroy());
  try {
    const { hostname, port } = new URL(`tcp://${req.url}`);
    const upstream = net.connect(Number(port), await resolvePublic(hostname), () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  } catch {
    client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  }
});
server.on('clientError', (_, socket) => socket.destroy());

let listening;
/** Launch arguments that send all of a browser's traffic through the proxy. */
async function proxyArgs() {
  listening ??= new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
    server.unref();
  });
  await listening;
  return [
    `--proxy-server=http://127.0.0.1:${server.address().port}`,
    '--proxy-bypass-list=<-loopback>', // browsers skip the proxy for localhost otherwise
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];
}

module.exports = { proxyArgs, resolvePublic };
