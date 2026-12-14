---
status: proposed
---

# Host Throughline on the Mac mini

Run Throughline and its persistent database on the Mac mini that runs Hermes. Hermes writes locally, and a Cloudflare Tunnel protected by Access gives remote MCP clients an authenticated HTTPS endpoint. Throughline credentials scope each agent's operations, while Discord is where the owner interacts with Hermes.

This keeps the database on the owner's hardware and lets compatible agents connect from outside the home network. Remote access depends on the Mac mini being online. Verify the first real handoff from a fresh Codex chat on a different network.
