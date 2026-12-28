"""E1: static audit of Nexus v1 agent (src/lib/engines/nexus-agent.ts, agent-system.ts).
Checks: each tool endpoint exists as a route and exports the tool's HTTP method;
v1 control-layer properties (approval gate, confidence source, verification) by grep.
Run: python3 eval/agent_v2/static_audit.py
"""
import json, re, pathlib, datetime
root = pathlib.Path(__file__).resolve().parents[2]
api = root / 'src/app/api'
agent = (root / 'src/lib/engines/nexus-agent.ts').read_text()
pipe = (root / 'src/lib/engines/agent-system.ts').read_text()

routes = {}
for f in api.rglob('route.ts'):
    rel = '/' + str(f.parent.relative_to(api)).replace('\\', '/')
    routes[rel] = set(re.findall(r'export\s+(?:async\s+)?function\s+(GET|POST|DELETE|PUT|PATCH)\b', f.read_text()))

tools = re.findall(r"name: '(\w+)',\s*description: '[^']*',\s*method: '(\w+)',\s*endpoint: '([^']*)'", agent)
rows = []
for name, method, endpoint in tools:
    if not endpoint:
        rows.append({'tool': name, 'method': method, 'endpoint': '', 'status': 'client-side'}); continue
    path = endpoint.replace('/api', '', 1)
    exists = path in routes
    exports = method in routes.get(path, set())
    rows.append({'tool': name, 'method': method, 'endpoint': endpoint,
                 'status': 'ok' if exists and exports else ('no route' if not exists else f'method {method} not exported')})

server_tools = [r for r in rows if r['status'] != 'client-side']
controls = {
    'approval_gate_present': bool(re.search(r'approv', agent, re.I)),
    'actions_execute_immediately': 'for (const action of actions)' in agent and 'executeAction(action' in agent,
    'action_parser': 'regex' if '\\[ACTION:' in agent else 'other',
    'tool_result_fed_back_to_model_as_data_marker': bool(re.search(r'untrusted|untrusted_tool_output', agent)),
    'confidence_from_math_random': 'Math.random()' in pipe and 'confidence' in pipe,
    # Code-level check only: a call to a verify/validate function. Prompt text ('verify the ...') does not count.
    'recommendation_verified_against_scores': bool(re.search(r'\b(verify|validate)\w*\s*\(', pipe, re.I)),
    'fixed_sleep_before_status_poll_ms': int((re.search(r'setTimeout\(r, (\d+)\)', agent) or [0, 0])[1]),
}
out = {
    'generatedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'v1_tools_total': len(tools),
    'v1_server_tools': len(server_tools),
    'v1_server_tools_ok': sum(1 for r in server_tools if r['status'] == 'ok'),
    'rows': rows,
    'controls': controls,
}
res = root / 'eval/results'
res.mkdir(parents=True, exist_ok=True)
(res / 'agent_v1_static_audit.json').write_text(json.dumps(out, indent=2))
print(f"v1 tools: {len(tools)}; server tools: {len(server_tools)}; ok: {out['v1_server_tools_ok']}")
for r in rows:
    if r['status'] != 'ok': print(r)
print(json.dumps(controls, indent=2))
