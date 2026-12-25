# AGENTS_YU.md — `superlcm` Agent 速查手册

> 人类大白话简介见 [`README_YU.md`](README_YU.md)；上游原版说明保留在 [`README.md`](README.md)。

## 1. 本机部署状态
- 私有远端：`git@github.com:yu381792/superlcm.git`（`main`）。
- 载体分工：Claude Code / Codex / dsh harness 侧保留可用；**Pi 侧已通过官方 `applyDisconnect('pi')` 断开**（`~/.superlcm-claude/pi-compaction.json` 中 `enabled: false`），AGY 侧走原生压缩 ＋ `agy-recent-tail` 钩子。
- 改动或重连前严禁影响正在运行的 Claude / Codex 侧配置。
