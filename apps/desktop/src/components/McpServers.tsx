import { type FormEvent, useEffect, useRef, useState } from "react";
import { Loader2, Plus, X } from "lucide-react";
import { api, type AgentMcpServers, type McpServerInput, type McpServer } from "../lib/api";
import { AgentIcon } from "../lib/models";
import { IS_WEB, platform } from "../lib/platform";
import { problemText, toast, useStore } from "../lib/store";
import { Segmented, Toggle } from "./Controls";

const field = "selectable min-w-0 rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs outline-none focus:border-accent";
const quiet = "rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-50";

/** The MCP servers that Suneiro keeps: on the Mac its own list and the agents' own servers, on the web the account's in Suneiro Cloud. */
export function McpServers() {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The server whose form is open; "new" for one more. */
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const saving = useRef<string | null>(null);
  const locked = useRef(false);
  const mounted = useRef(false);
  const draft = useRef(0);
  const subject = useStore(s => s.cloudAccount?.subject);
  const current = () => mounted.current && (!IS_WEB || useStore.getState().cloudAccount?.subject === subject);
  const edit = (id: string | null) => { if (id !== null && saving.current === id) return; draft.current++; setOpen(id); };
  const read = () => {
    setProblem(null);
    api.mcpServers().then(list => { if (current()) setServers(list); }, e => { if (current()) setProblem(problemText(e)); });
  };
  useEffect(() => {
    mounted.current = true;
    read();
    return () => { mounted.current = false; };
  }, []);

  const mutate = async (work: () => Promise<McpServer[]>, submitting?: number) => {
    if (!current() || locked.current) return;
    locked.current = true;
    if (submitting !== undefined) saving.current = open;
    setBusy(true);
    try {
      const list = await work();
      if (!current()) return;
      setServers(list);
      if (submitting === draft.current) edit(null);
    } catch (e) {
      if (!current()) return;
      if (submitting !== undefined) { if (draft.current === submitting) throw e; }
      else toast(problemText(e));
    } finally {
      saving.current = null;
      locked.current = false;
      if (current()) setBusy(false);
    }
  };
  const save = (input: McpServerInput) => mutate(() => api.saveMcpServer(input), draft.current);
  const remove = async (server: McpServer) => {
    if (await platform.confirm(`Remove ${server.name}? Its saved address and values are deleted.`, { title: "Remove MCP server", okLabel: "Remove" })) await mutate(() => api.removeMcpServer(server.id));
  };

  if (problem) {
    return (
      <div role="alert" className="text-xs text-warn">
        {problem} <button onClick={read} className="text-accent hover:underline">Try again</button>
      </div>
    );
  }
  if (!servers) return <div className="flex items-center gap-2 text-xs text-muted"><Loader2 size={12} className="animate-spin" /> Loading…</div>;

  return (
    <>
      <div className="space-y-2">
        {servers.map((server) => (
          <div key={server.id} className="rounded-lg border border-border bg-elevated px-3.5 py-3">
            {open === server.id ? (
              <ServerForm server={server} save={save} listBusy={busy} onClose={() => edit(null)} />
            ) : (
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{server.name}</div>
                  <div className="truncate text-xs text-muted">{[server.target, ...server.values].join(" · ")}</div>
                </div>
                <button disabled={saving.current === server.id} onClick={() => edit(server.id)} className={quiet} aria-label={`Edit ${server.name}`}>Edit</button>
                <button disabled={busy} onClick={() => void remove(server)} className={quiet} aria-label={`Remove ${server.name}`}>Remove</button>
                <Toggle disabled={busy} label={`Use ${server.name}`} checked={server.enabled} onChange={(on) => void mutate(() => api.enableMcpServer(server.id, on))} />
              </div>
            )}
          </div>
        ))}
        {open === "new" ? (
          <div className="rounded-lg border border-border bg-elevated px-3.5 py-3">
            <ServerForm save={save} listBusy={busy} onClose={() => edit(null)} />
          </div>
        ) : (
          <button disabled={saving.current === "new"} onClick={() => edit("new")} className="flex items-center gap-1.5 rounded px-1 py-1 text-xs text-muted hover:text-fg">
            <Plus size={12} /> Add server
          </button>
        )}
      </div>
      {!IS_WEB && <FromAgents />}
    </>
  );
}

type Row = { id: number; name: string; value: string; saved: boolean };

/** What is saved is never shown again, so an empty field keeps it. */
function ServerForm({ server, save, listBusy, onClose }: { server?: McpServer; listBusy: boolean; save: (input: McpServerInput) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(server?.name ?? "");
  const [kind, setKind] = useState<McpServer["kind"]>(server?.kind ?? "http");
  const nextId = useRef(0);
  const row = (name: string, saved: boolean): Row => ({ id: nextId.current++, name, value: "", saved });
  // Each kind has its own fields: nothing typed for one is ever sent as the other.
  const [drafts, setDrafts] = useState<Record<McpServer["kind"], { address: string; rows: Row[] }>>(() => {
    const draft = (of: McpServer["kind"]) => ({ address: "", rows: server?.kind === of ? server.values.map((name) => row(name, true)) : [] });
    return { http: draft("http"), command: draft("command") };
  });
  const { address, rows } = drafts[kind];
  const setAddress = (address: string) => setDrafts((all) => ({ ...all, [kind]: { ...all[kind], address } }));
  const setRows = (next: (rows: Row[]) => Row[]) => setDrafts((all) => ({ ...all, [kind]: { ...all[kind], rows: next(all[kind].rows) } }));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const http = kind === "http";
  const one = http ? "header" : "variable";

  const change = (id: number, part: Partial<Row>) => setRows((all) => all.map((r) => (r.id === id ? { ...r, ...part } : r)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (listBusy || busy) return;
    const used = rows.filter((r) => r.name.trim() || r.value);
    const names = used.map((r) => r.name.trim());
    if (new Set(names).size < names.length) return setProblem(`Each ${one} can be there only once.`);
    setBusy(true);
    setProblem(null);
    try {
      const values = Object.fromEntries(used.map((r) => [r.name.trim(), r.value || null]));
      await save({ id: server?.id ?? null, name: name.trim(), kind, address: address.trim() || null, values });
    } catch (e) {
      setProblem(problemText(e));
    } finally { setBusy(false); }
  };

  return (
    <form aria-label="MCP server" onSubmit={submit} className="space-y-3 text-xs" autoComplete="off">
      <fieldset disabled={busy} className="space-y-3 min-w-0">
      {!IS_WEB && !server && (
        <Segmented<McpServer["kind"]> value={kind} options={[["http", "Remote"], ["command", "Local command"]]} onChange={(next) => { setKind(next); setProblem(null); }} />
      )}
      <label className="block">
        <span className="mb-1 block font-medium">Name</span>
        <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="docs" spellCheck={false} className={`${field} w-64 max-w-full`} />
      </label>
      <label className="block">
        <span className="mb-1 block font-medium">{http ? "URL" : "Command"}</span>
        <input
          required={!server}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder={server ? `${server.target} · saved, leave empty to keep` : http ? "https://example.com/mcp" : "npx -y some-mcp-server"}
          spellCheck={false}
          className={`${field} w-full`}
        />
      </label>
      <div>
        <div className="mb-1 font-medium">{http ? "Headers" : "Environment variables"}</div>
        <div className="space-y-1.5">
          {rows.map((r) => (
            <div key={r.id} className="flex gap-1.5">
              <input aria-label={`Name of the ${one}`} readOnly={r.saved} value={r.name} onChange={(e) => change(r.id, { name: e.target.value })} placeholder={http ? "Authorization" : "API_KEY"} spellCheck={false} className={`${field} w-2/5`} />
              <input
                aria-label={`Value of ${r.name || `the ${one}`}`}
                type="password"
                autoComplete="new-password"
                value={r.value}
                onChange={(e) => change(r.id, { value: e.target.value })}
                placeholder={r.saved ? "Saved, leave empty to keep" : http ? "Bearer …" : "Value"}
                className={`${field} flex-1`}
              />
              <button type="button" onClick={() => setRows((all) => all.filter((x) => x.id !== r.id))} className={quiet} aria-label={`Remove ${r.name || one}`}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button type="button" onClick={() => setRows((all) => [...all, row("", false)])} className="flex items-center gap-1.5 rounded px-1 py-1 text-muted hover:text-fg">
            <Plus size={12} /> Add {one}
          </button>
        </div>
      </div>
      {problem && <p role="alert" className="text-del-fg">{problem}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={listBusy || busy} className="rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg disabled:opacity-50">{busy ? "Saving…" : "Save"}</button>
        <button type="button" onClick={onClose} className={quiet}>Cancel</button>
        <span className="text-[11px] text-muted">The {http ? "URL" : "command"} and all values are {IS_WEB ? "encrypted and never shown again." : "stored in your keychain and never shown again. Tasks get changes with their next message."}</span>
      </div>
      </fieldset>
    </form>
  );
}

function FromAgents() {
  const agents = useStore((s) => s.agentStatus);
  const [own, setOwn] = useState<AgentMcpServers[]>([]);
  useEffect(() => {
    void api.agentMcpServers().then(setOwn, (e) => toast(problemText(e)));
  }, []);
  const shown = own.filter((a) => a.servers.length || a.unreadable.length);
  return (
    <div>
      <div className="text-xs font-medium">From your agents</div>
      <p className="mt-1 mb-2 text-[11px] text-muted">
        {shown.length ? "Set up in the agent itself, for its own tasks. Suneiro only shows them." : "None of your agents has MCP servers in its own configuration."} Servers from plugins and account connectors aren’t listed.
      </p>
      <div className="space-y-2">
        {shown.map((a) => (
          <div key={a.agent} className="rounded-lg border border-border px-3.5 py-2.5 text-xs">
            <div className="flex items-center gap-2 font-medium">
              <AgentIcon agent={a.agent} size={13} /> {agents?.find((x) => x.id === a.agent)?.name ?? a.agent}
            </div>
            <ul className="mt-1.5 space-y-1">
              {a.servers.map((s) => (
                <li key={`${s.repo} ${s.name}`} className="flex gap-2">
                  <span className="min-w-0 truncate">{s.name}</span>
                  <span className="min-w-0 flex-1 truncate text-muted">{[s.target, s.repo && `only in ${s.repo}`].filter(Boolean).join(" · ")}</span>
                  {!s.enabled && <span className="text-faint">Off</span>}
                </li>
              ))}
            </ul>
            {a.unreadable.map((file) => <p key={file} className="mt-1.5 text-warn [overflow-wrap:anywhere]">Couldn’t read {file}</p>)}
          </div>
        ))}
      </div>
    </div>
  );
}
