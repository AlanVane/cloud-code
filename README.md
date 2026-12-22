# Cloud Code (Cloudflare + OpenCode)

**Cloud Code** is a containerized Agent solution that combines Cloudflare's powerful infrastructure with OpenCode's intelligent capabilities.

This is a TypeScript project based on Cloudflare Workers and Cloudflare Containers. It leverages Cloudflare's infrastructure to run and manage containerized workloads.

English | [简体中文](README.zh-CN.md)

## 🚀 Quick Start

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/miantiao-me/cloud-code)

### Prerequisites

- pnpm (recommended)
- Node.js (v20+ recommended)
- Wrangler CLI (`pnpm add -g wrangler`)

### Install Dependencies

```bash
pnpm install
```

### Local Development

Create a local variables file first. `.dev.vars` is gitignored; the template
documents which keys matter and which must stay uncommented for
`pnpm cf-typegen`:

```bash
cp .dev.vars.example .dev.vars
```

Start the local development server:

```bash
pnpm dev
# or
pnpm start
```

This command will start `wrangler dev`, simulating the Cloudflare Workers environment.

To bind host skills or commands directories into the local container, see
[docs/local-skill-mount.zh-CN.md](docs/local-skill-mount.zh-CN.md).

### Generate Type Definitions

If you modify the bindings in `wrangler.jsonc`, you need to regenerate the type files:

```bash
pnpm cf-typegen
```

## 📦 Deployment

Deploy your code to Cloudflare's global network:

```bash
pnpm deploy
```

See [docs/deployment.md](docs/deployment.md) for the secrets that must exist
before the first deploy, the v2 smoke test, monitoring changes and rollback.

## 📂 Project Structure

```
.
├── src/
│   ├── index.ts        # Workers entry file (ExportedHandler)
│   ├── container.ts    # AgentContainer class definition (extends Container)
│   └── sse.ts          # SSE (Server-Sent Events) stream processing logic
├── worker-configuration.d.ts # Auto-generated environment bindings types
├── wrangler.jsonc      # Wrangler configuration file
├── tsconfig.json       # TypeScript configuration
└── package.json
```

## 🔐 Secure Access (Basic Auth)

To protect your Agent from unauthorized access, this project supports standard HTTP Basic Auth authentication.

### Configuration

Set the following variables in `wrangler.jsonc` or in the Cloudflare Dashboard environment variables:

| Variable Name     | Description                                                  | Default |
| ----------------- | ------------------------------------------------------------ | ------- |
| `SERVER_PASSWORD` | Access password. If not set, authentication is **disabled**. | (empty) |
| `SERVER_USERNAME` | Access username.                                             | (empty) |

### Verification Logic

1. Authentication is only enabled when the `SERVER_PASSWORD` environment variable is set.
2. Client requests must include an `Authorization: Basic <credentials>` header.
3. If authentication fails, the server returns a `401 Unauthorized` status code.

> **Production:** Basic Auth renders the browser's native credentials dialog, cannot
> be logged out of, and cannot be revoked per user. For deployed Workers, prefer
> [Cloudflare Access](docs/cloudflare-access.md), which authenticates visitors at the
> edge before the Worker runs. Keep Basic Auth in `.dev.vars` for local `pnpm dev`,
> where Access does not apply — and do not enable both in production.

> `OPENCODE_PASSWORD` (see below) is a container API credential, not the browser gate.

## 🧩 OpenCode Version (v1 / v2)

The image installs one OpenCode major, selected by the `OPENCODE_MAJOR` build arg
(`image_vars` in `wrangler.jsonc`):

| `OPENCODE_MAJOR` | Start command    | Event stream    | API auth                    |
| ---------------- | ---------------- | --------------- | --------------------------- |
| `1` (default)    | `opencode web`   | `/global/event` | none                        |
| `2`              | `opencode serve` | `/api/event`    | Basic `opencode:<password>` |

The Worker speaks both APIs, so switching majors is a one-line change plus a rebuild:

```jsonc
"image_vars": { "OPENCODE_MAJOR": "2" }
```

OpenCode v2 requires a known container password: `OPENCODE_PASSWORD` is used when
set, otherwise it falls back to `SERVER_PASSWORD`. The Worker forwards it to the
container and authenticates its own `/api/*` requests with it.

> v2 uses a different data schema than v1. When switching majors, point `S3_PREFIX`
> at a fresh prefix (or use a new bucket); an existing v1 data directory is not
> safely reusable by v2.

See [docs/opencode-v2-migration.md](docs/opencode-v2-migration.md) for the measured
v1/v2 differences and validation notes. v2 images also bundle the
`oh-my-opencode-slim` orchestration plugin; see
[docs/oh-my-opencode-slim.md](docs/oh-my-opencode-slim.md) for what it adds, how it
is packaged and how to change the preset.

## 💾 Data Persistence (S3/R2)

Cloud Code containers have built-in support for S3-compatible storage (such as Cloudflare R2, AWS S3), using `TigrisFS` to mount object storage as a local filesystem for persistent data storage.

### Environment Variable Configuration

To enable data persistence, configure the following environment variables in the container runtime:

| Variable Name          | Description                                  | Required | Default |
| ---------------------- | -------------------------------------------- | -------- | ------- |
| `S3_ENDPOINT`          | S3 API endpoint address                      | ✅ Yes   | -       |
| `S3_BUCKET`            | Bucket name                                  | ✅ Yes   | -       |
| `S3_ACCESS_KEY_ID`     | Access key ID                                | ✅ Yes   | -       |
| `S3_SECRET_ACCESS_KEY` | Access key secret                            | ✅ Yes   | -       |
| `S3_REGION`            | Storage region                               | ❌ No    | `auto`  |
| `S3_PATH_STYLE`        | Whether to use Path Style access             | ❌ No    | `false` |
| `S3_PREFIX`            | Path prefix (subdirectory) within the bucket | ❌ No    | (root)  |
| `TIGRISFS_ARGS`        | Additional mount arguments for TigrisFS      | ❌ No    | -       |

### How It Works

1. **Mount Point**: When the container starts, the S3 bucket is mounted at `/root/s3`.
2. **Working Directory**: The actual workspace is located at `/root/s3/workspace`.
3. **OpenCode Configuration**: OpenCode's configuration files (XDG directory) are also stored in `/root/s3/.opencode`, ensuring editor state persistence.
4. **Initialization**:
   - If the S3 bucket (or specified prefix path) is empty, the container will automatically copy the preset `workspace` directory contents into it.
   - If S3 configuration is missing, the container will fall back to non-persistent local directory mode.

## 🌐 Tunnel Exposure (Cloudflared)

The container comes pre-installed with the `cloudflared` CLI, which can be used to expose services running inside the container (such as development servers, web applications) to the public internet via Cloudflare Tunnel.

This is useful in the following scenarios:

- Debugging web services running inside the container
- Temporarily sharing development environments
- Configuring SSH access

Usage example (in the container terminal):

```bash
# Expose port 8080 inside the container to the public internet
cloudflared tunnel --url http://localhost:8080
```

## 🛠 Tech Stack

- **Runtime**: Cloudflare Workers
- **Language**: TypeScript
- **Core Libraries**:
  - `cloudflare:workers`: Workers standard library
  - `@cloudflare/containers`: Container management and interaction
- **Tools**: Wrangler
- **Container Environment**:
  - `nikolaik/python-nodejs`: Python 3.12 + Node.js 22
  - `tigrisfs`: S3 filesystem mount
  - `cloudflared`: Cloudflare Tunnel client
  - `opencode`: Intelligent coding Agent

## 📝 Development Guidelines

The official language for this project is **English** (code, comments, and commit messages are in English). This README is the English version. For detailed development guidelines, code style, and Agent behavior rules, please refer to [AGENTS.md](./AGENTS.md).
