# local-terminal-mcp

Server MCP remote berbasis **Bun + TypeScript + ElysiaJS** untuk menghubungkan AI web (Claude.ai / ChatGPT web / client MCP Streamable HTTP lainnya) ke terminal dan filesystem lokal.

## Setup

1. Buat file `.env` dari contoh dan isi token acak:
   ```bash
   cp .env.example .env
   bun run token:gen
   ```
   Tempel output token ke `MCP_AUTH_TOKEN` di `.env`.

2. Jalankan server:
   ```bash
   bun run start
   # atau mode watch:
   bun run dev
   ```

Default server berjalan di `http://127.0.0.1:3737`.

## Endpoint

Server sengaja **tidak** memakai prefix `/mcp` agar kamu bebas mengatur path di tunnel/reverse proxy:

| Endpoint | Autentikasi | Keterangan |
| --- | --- | --- |
| `GET /health` | Tidak ada | Health check |
| `ALL /` | `Authorization: Bearer <MCP_AUTH_TOKEN>` | Streamable HTTP MCP |
| `ALL /:secret` | Segment URL = `MCP_AUTH_TOKEN` (jika `ALLOW_SECRET_PATH=true`) | Alternatif untuk AI web tanpa custom header |

Contoh jika di tunnel kamu mount prefix `/mcp` ke `http://127.0.0.1:3737`:
- Dengan Bearer header: `https://domain-kamu/mcp`
- Dengan secret path: `https://domain-kamu/mcp/<MCP_AUTH_TOKEN>`

## Daftar Tools

**Terminal:**
- `run_command` — eksekusi perintah shell one-shot atau `background: true`
- `session_create` — buat sesi shell persisten (`cwd`, env, state tetap tersimpan)
- `session_exec` — jalankan perintah di sesi persisten
- `session_list` — daftar sesi shell aktif
- `session_close` — tutup sesi shell
- `process_list` — daftar proses background
- `process_output` — ambil output stdout/stderr proses background
- `process_kill` — kirim sinyal (`SIGTERM`/`SIGKILL`/`SIGINT`) ke proses background

**File:**
- `read_file` — baca file UTF-8 (dukungan `start_line` / `end_line`)
- `write_file` — buat/timpa/append file (otomatis buat parent dir)
- `edit_file` — ganti teks eksak di dalam file
- `list_dir` — lihat isi direktori beserta tipe, ukuran, dan mtime

## Keamanan & Audit

- Server ini memberi **akses penuh** ke terminal dan filesystem lokal (tanpa blocklist perintah).
- Semua akses wajib melewati `MCP_AUTH_TOKEN` dengan perbandingan *constant-time*.
- Jangan pernah expose langsung ke publik tanpa HTTPS dan jangan commit `.env`.
- Semua percobaan auth gagal dan pemanggilan tool dicatat di `logs/audit.jsonl`.
- Jika tunnel/proxy kamu mem-buffer SSE, set `ENABLE_JSON_RESPONSE=true` di `.env`.
