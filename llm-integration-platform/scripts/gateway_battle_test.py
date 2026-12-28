#!/usr/bin/env python3
"""Battle test for the Nexus OpenAI-compatible gateway (/v1).

Exercises what real clients do (OpenAI SDK, OpenClaw-style agent requests, LangChain-style shapes),
the limits, the model power states and failure paths, and prints a pass/fail table plus a JSON report.

    NEXUS_PASSWORD=... python3 scripts/gateway_battle_test.py [--base http://localhost:7777] [--public https://...]

Creates its own keys and revokes them at the end. Needs at least two small GGUF models on the server.
"""
import argparse, concurrent.futures as cf, json, os, statistics, sys, time, urllib.error, urllib.request

ap = argparse.ArgumentParser()
ap.add_argument('--base', default='http://localhost:7777')
ap.add_argument('--public', default='')
ap.add_argument('--small', default='LFM2.5-350M-Q4_K_M')
ap.add_argument('--tools-model', default='LFM2.5-1.2B-Instruct-Q4_K_M')
ap.add_argument('--third', default='LFM3-1.7B-QAD-Q4_0')
ap.add_argument('--out', default='')
args = ap.parse_args()
B = args.base.rstrip('/')
results = []


def http(method, path, token=None, body=None, headers=None, base=None, timeout=180, raw=False):
    h = {'Content-Type': 'application/json', **(headers or {})}
    if token: h['Authorization'] = f'Bearer {token}'
    data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
    req = urllib.request.Request((base or B) + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            txt = r.read().decode(); return r.status, (txt if raw else _j(txt)), {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        txt = e.read().decode(); return e.code, (txt if raw else _j(txt)), {k.lower(): v for k, v in e.headers.items()}


def _j(t):
    try: return json.loads(t)
    except Exception: return t


def check(name, ok, detail=''):
    results.append({'test': name, 'ok': bool(ok), 'detail': str(detail)[:200]})
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {str(detail)[:120]}", flush=True)


def chat(token, model, msgs, **kw):
    return http('POST', '/v1/chat/completions', token, {'model': model, 'messages': msgs, **kw})


def stream(token, model, msgs, base=None, abort_after=None, **kw):
    req = urllib.request.Request((base or B) + '/v1/chat/completions', method='POST',
                                 data=json.dumps({'model': model, 'messages': msgs, 'stream': True, **kw}).encode(),
                                 headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
    t0 = time.time(); first = None; lines = []
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            for line in r:
                line = line.decode().strip()
                if not line: continue
                if first is None: first = time.time() - t0
                lines.append(line)
                if abort_after and len(lines) >= abort_after: break
            return r.status, lines, first, time.time() - t0
    except urllib.error.HTTPError as e:
        return e.code, [e.read().decode()], None, time.time() - t0


def text_of(lines):
    out = ''
    for l in lines:
        if l.startswith('data: ') and '[DONE]' not in l:
            try: out += (json.loads(l[6:])['choices'][0]['delta'].get('content') or '')
            except Exception: pass
    return out


# ── setup ──
pw = os.environ.get('NEXUS_PASSWORD') or sys.exit('set NEXUS_PASSWORD')
st, j, _ = http('POST', '/api/auth/login', body={'email': os.environ.get('NEXUS_EMAIL', 'admin@nexus.local'), 'password': pw})
ADMIN = j['token']
adm = lambda b: http('POST', '/api/gateway/models', ADMIN, b)
mk = lambda **kw: http('POST', '/api/gateway/keys', ADMIN, {'name': 'battle-test', **kw})[1]
adm({'autoLoad': True})
for m in (args.small, args.tools_model): adm({'model': m, 'action': 'expose'})
adm({'model': args.third, 'action': 'hide'})
K = mk(rpm=1000, maxConcurrent=8)['secret']
created = [K]
SM, TM = args.small, args.tools_model
U = [{'role': 'user', 'content': 'Say hello in five words.'}]

# A. auth
check('A1 no key -> 401', http('GET', '/v1/models')[0] == 401)
check('A2 wrong key -> 401', http('GET', '/v1/models', 'nxk_wrong')[0] == 401)
check('A3 X-Api-Key header works', http('GET', '/v1/models', headers={'X-Api-Key': K})[0] == 200)
r = mk(); created.append(r['secret']); http('DELETE', f"/api/gateway/keys?id={r['key']['id']}", ADMIN)
check('A4 revoked key -> 401 immediately', http('GET', '/v1/models', r['secret'])[0] == 401)
check('A5 user session cannot be used as API key', http('GET', '/v1/models', ADMIN)[0] == 401)

# B. models
st, j, _ = http('GET', '/v1/models', K); ids = [m['id'] for m in j['data']]
check('B1 list shows exposed models', SM in ids and TM in ids, ids)
check('B2 hidden model not listed', args.third not in ids)
check('B3 context_length advertised', all(m.get('context_length') for m in j['data']), j['data'][0].get('context_length'))
check('B4 GET /v1/models/{id}', http('GET', f'/v1/models/{SM}', K)[0] == 200)
check('B5 unknown model -> 404 model_not_found', (lambda s: s[0] == 404 and s[1]['error']['code'] == 'model_not_found')(http('GET', '/v1/models/nope', K)))
R = mk(models=[SM]); created.append(R['secret'])
check('B6 allow-listed key sees only its model', [m['id'] for m in http('GET', '/v1/models', R['secret'])[1]['data']] == [SM])
check('B7 allow-listed key refused other model', chat(R['secret'], TM, U)[0] == 404)

# C. basics
t0 = time.time(); st, j, _ = chat(K, SM, U, max_tokens=20); cold = time.time() - t0
check('C1 non-stream 200 with content and usage', st == 200 and j['choices'][0]['message']['content'] and j.get('usage'), f'{cold:.1f}s (may include wake-up)')
st, lines, first, total = stream(K, SM, [{'role': 'user', 'content': 'Count from 1 to 10.'}], max_tokens=40)
check('C2 stream ends with [DONE] and has usage', st == 200 and lines[-1] == 'data: [DONE]' and any('"usage"' in l for l in lines), f'first byte {first:.2f}s')
st, j, _ = chat(K, SM, [{'role': 'user', 'content': 'Write a long story about the sea.'}], max_completion_tokens=12)
check('C3 max_completion_tokens honoured', st == 200 and j['usage']['completion_tokens'] <= 12, j.get('usage'))
a = chat(K, SM, U, temperature=0, seed=7, max_tokens=16)[1]; b = chat(K, SM, U, temperature=0, seed=7, max_tokens=16)[1]
check('C4 temperature 0 + seed is repeatable', a['choices'][0]['message']['content'] == b['choices'][0]['message']['content'])
st, j, _ = chat(K, SM, [{'role': 'user', 'content': 'List: apple, banana, cherry, date'}], stop=['cherry'], max_tokens=40)
check('C5 stop sequence respected', st == 200 and 'cherry' not in (j['choices'][0]['message']['content'] or '').lower())
st, j, _ = chat(K, TM, [{'role': 'user', 'content': 'Give a JSON object with keys name and age for a person called Ana aged 30.'}], response_format={'type': 'json_object'}, max_tokens=60)
try: ok = isinstance(json.loads(j['choices'][0]['message']['content']), dict)
except Exception: ok = False
check('C6 response_format json_object gives valid JSON', st == 200 and ok, j['choices'][0]['message']['content'] if st == 200 else j)
st, j, _ = chat(K, SM, [{'role': 'user', 'content': 'Répète: 日本語 😀 ñ'}], max_tokens=20)
check('C7 unicode in and out', st == 200)

# D. client shapes
st, j, _ = chat(K, SM, [{'role': 'developer', 'content': 'Answer briefly.'}, {'role': 'system', 'content': 'You are kind.'}, {'role': 'user', 'content': [{'type': 'text', 'text': 'Hi'}, {'type': 'text', 'text': 'there'}]}], max_tokens=10, store=True, metadata={'a': '1'}, user='u1', prompt_cache_key='k', reasoning_effort='low', service_tier='auto')
check('D1 developer role + 2 system msgs + content parts + unknown fields', st == 200, j if st != 200 else '')
check('D2 n=2 -> 400', chat(K, SM, U, n=2)[0] == 400)
check('D3 empty messages -> 400', chat(K, SM, [])[0] == 400)
check('D4 invalid JSON -> 400', http('POST', '/v1/chat/completions', K, b'{oops')[0] == 400)
check('D5 unknown role -> 400', chat(K, SM, [{'role': 'wizard', 'content': 'x'}])[0] == 400)
check('D6 2.1 MB body -> 413', chat(K, SM, [{'role': 'user', 'content': 'x' * 2_100_000}])[0] == 413)
check('D7 missing model -> 400', http('POST', '/v1/chat/completions', K, {'messages': U})[0] == 400)

# E. tools (agent clients)
tool = {'type': 'function', 'function': {'name': 'get_weather', 'description': 'Current weather for a city', 'parameters': {'type': 'object', 'properties': {'city': {'type': 'string'}}, 'required': ['city']}}}
st, j, _ = chat(K, TM, [{'role': 'user', 'content': 'What is the weather in Paris? Use the tool.'}], tools=[tool], tool_choice='auto', max_tokens=100)
calls = j['choices'][0]['message'].get('tool_calls') if st == 200 else None
check('E1 tools accepted; tool call returned', st == 200 and bool(calls), json.dumps(calls)[:120] if calls else j)
if calls:
    msgs = [{'role': 'user', 'content': 'What is the weather in Paris? Use the tool.'}, {'role': 'assistant', 'content': None, 'tool_calls': calls},
            {'role': 'tool', 'tool_call_id': calls[0].get('id', 'call_0'), 'content': '{"temp_c": 18, "sky": "cloudy"}'}]
    st, j, _ = chat(K, TM, msgs, tools=[tool], max_tokens=60)
    check('E2 tool result round trip answered', st == 200 and (j['choices'][0]['message']['content'] or ''), (j['choices'][0]['message']['content'] or '')[:80] if st == 200 else j)
st, lines, first, total = stream(K, TM, [{'role': 'user', 'content': 'Weather in Rome? Use the tool.'}], tools=[tool], max_tokens=100)
check('E3 streamed tool call deltas', st == 200 and any('tool_calls' in l for l in lines) and lines[-1] == 'data: [DONE]')
# OpenClaw-sized request: long system prompt, 24 tools, streaming with usage, extra fields
big_sys = ('You are OpenClaw, a personal assistant running on the user\'s machine. ' + 'Follow the safety rules, use tools when needed, keep answers short. ' * 120)
tools24 = [{'type': 'function', 'function': {'name': f'tool_{i}', 'description': f'Tool number {i} that does task {i}', 'parameters': {'type': 'object', 'properties': {'arg': {'type': 'string'}}}}} for i in range(24)]
st, lines, first, total = stream(K, TM, [{'role': 'system', 'content': big_sys}, {'role': 'user', 'content': 'Just say hi.'}], tools=tools24, stream_options={'include_usage': True}, store=False, parallel_tool_calls=True, max_completion_tokens=40)
usage = next((json.loads(l[6:]).get('usage') for l in reversed(lines) if l.startswith('data: {') and '"usage"' in l), None)
check('E4 OpenClaw-style request (long system prompt + 24 tools + stream)', st == 200 and lines[-1] == 'data: [DONE]', f"prompt tokens {usage and usage.get('prompt_tokens')}, first byte {first and round(first, 2)}s, total {total:.1f}s")

# F. context overflow
huge = [{'role': 'user', 'content': 'word ' * 40000}]
st, j, _ = chat(K, SM, huge, max_tokens=5)
check('F1 over-long prompt -> 400 context_length_exceeded', st == 400 and j['error']['code'] == 'context_length_exceeded', j['error'] if isinstance(j, dict) and 'error' in j else st)
st, lines, *_ = stream(K, SM, huge, max_tokens=5)
check('F2 same when streaming (status, not a broken stream)', st == 400, st)

# G. limits
L = mk(rpm=5, maxConcurrent=1); created.append(L['secret'])
codes = [http('GET', '/v1/models', L['secret']) for _ in range(7)]
check('G1 rpm limit -> 429 with Retry-After', [c[0] for c in codes][-1] == 429 and 'retry-after' in codes[-1][2], [c[0] for c in codes])
C1 = mk(rpm=100, maxConcurrent=1); created.append(C1['secret'])
with cf.ThreadPoolExecutor(3) as ex:
    sts = list(ex.map(lambda _: chat(C1['secret'], SM, [{'role': 'user', 'content': 'Write three sentences.'}], max_tokens=60)[0], range(3)))
check('G2 concurrency limit -> 429 too_many_concurrent', 429 in sts and 200 in sts, sts)

# H. load
P = mk(rpm=2000, maxConcurrent=8); created.append(P['secret'])
def one(i):
    t = time.time(); s, j, _ = chat(P['secret'], SM if i % 2 else TM, [{'role': 'user', 'content': f'Give me fact number {i} about space in one sentence.'}], max_tokens=40)
    return s, time.time() - t, (j.get('usage') or {}).get('completion_tokens', 0) if s == 200 else 0
t0 = time.time()
with cf.ThreadPoolExecutor(8) as ex: rs = list(ex.map(one, range(24)))
wall = time.time() - t0; lat = sorted(r[1] for r in rs)
check('H1 24 requests, 8 at a time, two models: all 200', all(r[0] == 200 for r in rs), f"p50 {statistics.median(lat):.2f}s p95 {lat[int(0.95 * len(lat)) - 1]:.2f}s, {sum(r[2] for r in rs) / wall:.0f} tok/s aggregate")

# I. power states
adm({'model': SM, 'action': 'unload'}); adm({'autoLoad': False})
st, j, _ = chat(K, SM, U)
check('I1 asleep + wake off -> 503 model_off', st == 503 and j['error']['code'] == 'model_off')
adm({'autoLoad': True})
with cf.ThreadPoolExecutor(6) as ex:
    t0 = time.time(); sts = list(ex.map(lambda _: chat(K, SM, U, max_tokens=8)[0], range(6))); wake = time.time() - t0
procs = [m for m in http('GET', '/api/gateway/models', ADMIN)[1]['models'] if m['id'] == SM]
import subprocess
ps = subprocess.run(['ps', '-eo', 'stat,args'], capture_output=True, text=True).stdout.splitlines()
n_proc = sum(1 for l in ps if not l.startswith('Z') and '/llama-server -m ' in l and f'{SM}.gguf' in l)
check('I2 six requests to an asleep model: all 200, one process started', all(s == 200 for s in sts) and n_proc == 1, f'{sts}, processes {n_proc}, wake {wake:.1f}s')

# J. eviction (max 2 awake)
adm({'model': args.third, 'action': 'expose'})
st, j, _ = chat(K, args.third, U, max_tokens=8)
states = {m['id']: m['state'] for m in http('GET', '/api/gateway/models', ADMIN)[1]['models']}
check('J1 third model wakes; an idle one is put to sleep (max 2 awake)', st == 200 and sum(1 for s in states.values() if s == 'running') <= 2, states)
adm({'model': args.third, 'action': 'hide'})

# K. busy model cannot be switched off without force
with cf.ThreadPoolExecutor(1) as ex:
    fut = ex.submit(chat, K, SM, [{'role': 'user', 'content': 'Write a 200 word story.'}], max_tokens=300)
    time.sleep(0.8)
    st_unload = adm({'model': SM, 'action': 'unload'})[0]
    fut.result()
check('K1 unload while answering -> 409', st_unload == 409, st_unload)

# L. cancel releases the slot
C2 = mk(rpm=100, maxConcurrent=1); created.append(C2['secret'])
stream(C2['secret'], SM, [{'role': 'user', 'content': 'Write a very long story.'}], max_tokens=1500, abort_after=4)
time.sleep(1.0)
check('L1 cancelled stream frees the key\'s slot', chat(C2['secret'], SM, U, max_tokens=5)[0] == 200)

# M. other endpoints
st, j, _ = http('POST', '/v1/completions', K, {'model': SM, 'prompt': 'The capital of France is', 'max_tokens': 5})
check('M1 /v1/completions', st == 200 and j['choices'][0].get('text') is not None)
check('M2 /v1/embeddings -> 501 JSON', http('POST', '/v1/embeddings', K, {'model': SM, 'input': 'x'})[0] == 501)
check('M3 /v1/responses -> 501 JSON', http('POST', '/v1/responses', K, {'model': SM, 'input': 'x'})[0] == 501)
check('M4 unknown /v1 path -> 404 JSON', (lambda s: s[0] == 404 and isinstance(s[1], dict))(http('GET', '/v1/nothing', K)))
st, _, h = http('OPTIONS', '/v1/chat/completions', headers={'Origin': 'https://example.com', 'Access-Control-Request-Method': 'POST'}, raw=True)
check('M5 CORS preflight', st == 204 and h.get('access-control-allow-origin') == '*', st)

# N. OpenAI SDK
try:
    from openai import OpenAI
    c = OpenAI(base_url=B + '/v1', api_key=K)
    ok = SM in [m.id for m in c.models.list().data]
    r = c.chat.completions.create(model=SM, messages=U, max_tokens=10)
    s = ''.join((ch.choices[0].delta.content or '') for ch in c.chat.completions.create(model=SM, messages=U, max_tokens=10, stream=True) if ch.choices)
    check('N1 official OpenAI SDK: list, create, stream', ok and r.choices[0].message.content and s)
except ImportError:
    check('N1 official OpenAI SDK', True, 'skipped (openai not installed)')

# O. public URL
if args.public:
    st, lines, first, total = stream(K, SM, U, base=args.public.rstrip('/'), max_tokens=20)
    check('O1 streaming through the public URL', st == 200 and lines[-1] == 'data: [DONE]', f'first byte {first and round(first, 2)}s')

# cleanup
for k in http('GET', '/api/gateway/keys', ADMIN)[1]['keys']:
    if k['name'] == 'battle-test' and not k.get('revokedAt'): http('DELETE', f"/api/gateway/keys?id={k['id']}", ADMIN)
for m in (SM, TM): adm({'model': m, 'action': 'hide'})
passed = sum(r['ok'] for r in results)
print(f'\n{passed}/{len(results)} passed')
if args.out: json.dump({'passed': passed, 'total': len(results), 'results': results, 'at': time.strftime('%Y-%m-%d %H:%M:%S')}, open(args.out, 'w'), indent=1)
sys.exit(0 if passed == len(results) else 1)
