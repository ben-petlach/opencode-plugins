# Subagent Control for OpenCode

This server-only plugin gives orchestrators two tools to inspect and stop their own child subagents. Sessions without the `subagent` tool do not see them. Side Chat sessions and their subtrees are excluded.

Add this folder's absolute path to the `plugins` array in `~/.config/opencode/opencode.json`, then restart OpenCode. The checked-in `dist/server.js` is ready to use.

- `subagent_status` reports live state, elapsed time, and compact previews of active and recent tool calls. Pass `sessionID` to inspect a specific descendant, or omit it to list workers. Previews omit inline attachment data but can still contain sensitive text.
- `subagent_abort` interrupts the selected worker and its non-archived descendants without resuming them. It waits up to 15 seconds by default. Treat the tree as stopped only when `settled` is `true`. `stoppedDescendants` contains the nested workers that were interrupted and confirmed idle.

Built with the OpenCode 2.3.2 SDK and verified on OpenCode 2.4.2. To develop with Node 22.18 or later: `npm install`, `npm run check`, `npm test`, `npm run build`.
