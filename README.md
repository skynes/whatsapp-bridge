# whatsapp-bridge

[MIT license](LICENSE) | [Third-party software](THIRD_PARTY.md)

[Contributing](CONTRIBUTING.md) · [Private security reports](SECURITY.md)

Optional agent access: run the separate `messenger-mcp` stdio server with
`MCP_WHATSAPP_URL`, `MCP_WHATSAPP_ACCOUNT`, `MCP_WHATSAPP_TOKEN` (API_TOKEN)
and `MCP_WHATSAPP_CHATS` (JSON alias to JID string). Configure these only in
the trusted launcher. Never pass SESSION_KEY. MCP is not required by this service.

Unofficial Baileys linked-device service, not the WhatsApp Business Cloud API. Account restrictions are possible; history is a partial local cache.
Runs as an independent HTTP service or an ESM library. No cloud account or
host integration required beyond the messaging provider itself.

## Run on Linux

Use Node.js 22+ on a local POSIX filesystem. Tests use a temporary empty volume,
synthetic credentials and a loopback server. They do not link a real account.

```sh
npm ci --ignore-scripts
npm test
umask 077
cp -n .env.example .env
```

Set `API_TOKEN` to a random token of at least 32 characters without spaces.
Set `SESSION_KEY` to a separate 32-byte random value encoded in base64.
Use `DATA_DIR=./data` for local storage. The directory must be private (0700).
Generate each secret separately, e.g. `openssl rand -base64 32`. Keep secrets
out of shell history, source control and logs. For local development run
`node --env-file=.env server.js`. With variables already exported use `npm start`.
The default bind is `127.0.0.1:3082`.

## Docker

### Self-host on a PC or VPS

Use a reviewed checkout on your own Linux server or a PC with Linux containers.
Create `.env` from `.env.example` and set the secrets above **on that machine**.
Keep the file private (0600 on Linux). Use a separate Compose project per installation.
Do not run the native and container examples together.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

The service listens only on host loopback. For a remote server forward that port
from your own PC over SSH; do not open it in the firewall:

```sh
ssh -N -L 127.0.0.1:3082:127.0.0.1:3082 user@your-server
```

Use a trusted owner client for the QR flow below, not an agent or chat window.
The HTTP service does not include a web dashboard. A running container is not a
linked account. Keep your PC awake for continuous service. `docker compose stop`
stops the service without deleting its volume or cancelling a server rental.
Use `docker compose start` to resume. Back up the stopped volume and keys separately
before upgrading. Never share a volume between writers.

### Single-container alternative

Use a dedicated named volume; set `DATA_DIR=/app/data` in the container.
The example overrides local bind settings in the template. It publishes only on loopback.

```sh
docker build -t whatsapp-bridge .
docker run --rm --env-file .env -e PORT=3082 -e HOST=0.0.0.0 -e ALLOW_NON_LOOPBACK=true -e DATA_DIR=/app/data -p 127.0.0.1:3082:3082 -v whatsapp-bridge-data:/app/data whatsapp-bridge
```

## [HTTP contract](docs/openapi.json)

Every route requires `Authorization: Bearer <API_TOKEN>`, including `GET /health`,
`GET /ready` and `GET /v1/capabilities`. Start with `POST /v1/accounts/example/connect`
and `{"confirmed":true}`. Poll `GET /v1/accounts/example/status` and show the QR
only to the owner. After linking, list `GET /v1/accounts/example/chats`.
Poll `GET .../events` with a durable cursor; resync after HTTP 410. For writes,
keep one idempotency key per operation. Never blindly resend an unknown outcome.

Use a new, dedicated volume. The standalone vault format is `whatsapp-bridge/v1`.
Offline backup or rotation: `npm run vault:transfer -- SOURCE NEW_DIR KEY_FILE [NEW_KEY_FILE]`.
Stop the writer first. Key files must be private (0600) and contain the same
32-byte keys as above encoded as 64 hexadecimal characters, not base64.

Use JSON with `Content-Type: application/json` unless the contract calls for a
binary stream. Replace `example` with an opaque ID chosen by a trusted host.
A service token covers **all accounts on this instance**. Never pass it to a
browser or model. Check the owner, scope and consent before each call. Use
private networking and authenticated TLS across hosts. Keep one writer per
volume and retain its encryption key across restarts. Protect the entire
volume, including metadata and temporary media. Never share the directory
with another installation. Do not log request URLs, headers or bodies.

## Library

```js
import { normalize } from './index.js';
const message = normalize({ key: { remoteJid: '12345@g.us', id: 'example' },
  message: { conversation: 'Example' } });
console.log(message.text);
```
