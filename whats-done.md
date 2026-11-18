# What's Done — and What Each Step Actually Means

> **Purpose of this file.** `status.md` answers *"what do I do next?"*. This file
> answers *"what did I just do, and why did it matter?"* — the stated goal of the
> project is **"I want to fully understand how it works,"** so every step below is
> written up with the reasoning, not just the outcome.
>
> Covers **Phase 0 (Setup)**, **Phase 1 (Prove the API calls)**,
> **Phase 2 (Ingest)**, **Phase 3 (Query)**, **Phase 4 (UI)** and
> **Phase 5 (Experiments)** — the whole project, complete.
> The measured findings from Phase 5 live in their own file,
> [`notes.md`](./notes.md); this file records what was built and why.
> Last updated: 2026-09-22.

---

## The one-paragraph version

**Phases 0 and 1** put the four external things the project depends on — an OpenAI account with credit, a Postgres
database with `pgvector` turned on, a schema, and a working Node project — into a
known-good state, and then **proved each one works in isolation** before writing
a single line of pipeline code. That ordering is deliberate: when the full
pipeline misbehaves later, the two HTTP calls and the database are already
eliminated as suspects.

**Phase 2** then built the first half of the pipeline itself —
`paste → chunk → embed → store` — as four small modules and three HTTP routes,
verified with `curl` and no UI.

**Phase 3** built the second half — `question → embed → search → prompt →
answer` — and with it **the project's success criterion now passes end to end**:
ask about a fact only the pasted document contains, get the right answer plus
the chunk it came from; delete the document, ask again, get "I don't know."

**Phase 4** put a browser on all of it: two pages, no framework, no build step,
and the sources panel that makes every answer checkable against the text it came
from.

**Phase 5** then broke it on purpose — each of the five knobs turned to its
extremes to see what each one is actually holding up. That phase is the reason
the project exists, and it changed two things I thought I understood.

---

# Phase 0 — Setup

**Goal:** get accounts, keys, database and project skeleton in place.
**Why it comes first:** none of it is code, and one step (OpenAI billing) can
block everything else for reasons that have nothing to do with programming.

---

## 0.1 — OpenAI credits · done

**What was done:** a platform.openai.com account with prepaid credit added
(~$5), and a spending limit set.

**Why this is step one.** It is the only step in the entire project that can stop
you dead for a non-technical reason. The trap it exists to avoid:

> **A ChatGPT Plus subscription grants zero API access.** They are separate
> products with separate billing. An API key created under a Plus account is a
> *valid* key that fails every call with a quota error — which reads like a bug
> in your code, not a billing problem.

**Is $5 enough?** Yes, by a wide margin. The whole POC costs well under $1. For
calibration, the three test scripts we ran in Phase 1 consumed **56 tokens
total** — roughly $0.00002.

**The spending limit is not paranoia.** The one genuine way to burn credit fast
on a project like this is a loop around an API call — a retry that never gives
up, or an accidental `while`. This is also why `architecture.md` § 9 bans retry
logic outright in the MVP.

---

## 0.2 — API key created · done

**What was done:** an API key generated and stored in `.env`.

**The thing to understand:** this key is a **bearer** credential. Anyone holding
the string can spend your credit. That single fact drives the entire shape of
this application's architecture:

- The browser never calls OpenAI. It calls *our* Express server, which calls
  OpenAI. That is the only reason this project has a backend at all.
- `.env` went into `.gitignore` **before** any commit existed, not after. Key
  scrapers crawl GitHub continuously, and deleting a commit does not help — it is
  already indexed.

This is `risks.md` § R-1, and it is the single security rule the POC enforces.

---

## 0.3 — Supabase project · done

**What was done:** a free-tier Supabase project created.

**What Supabase is, in this project:** a hosted Postgres database with an HTTP
API in front of it. We are using almost none of its product surface — no auth, no
storage, no edge functions. We want two things:

1. **Postgres with the `pgvector` extension available**, which is what makes
   vector search possible without running a separate vector database.
2. **HTTP access (PostgREST)**, so `@supabase/supabase-js` can talk to it from a
   laptop with no connection string, no connection pooler and no firewall
   negotiation.

**Why not Pinecone / Chroma / Qdrant?** Because a separate vector database means
the chunk *text* lives in one system and the chunk *embedding* lives in another,
and they can drift out of sync. At this corpus size there is no performance
argument for it whatsoever (D-003).

---

## 0.4 — Credentials copied · done

**What was done:** the project `URL` and the **`service_role`** key copied into
`.env`.

**The distinction that matters.** Supabase gives you two keys:

| Key | Who it is for | What it does |
|---|---|---|
| `anon` | Browsers | Public. Row Level Security applies to it. |
| `service_role` | Trusted servers | **Bypasses Row Level Security entirely.** |

We use `service_role` because our Express server is the only client of this
database and it needs unrestricted read/write. The consequence: **that key must
never reach the browser.** Same rule as the OpenAI key, same reason.

**Verified:** all six variables load from `.env` — checked by printing each name
with only its *length*, never its value.

---

## 0.5 — `schema.sql` written and run · done

**What was done:** `schema.sql` written from `architecture.md` § 4 and run in the
Supabase SQL editor. It creates, in one pass: the `vector` extension, four
tables, three indexes, RLS on all four tables, and the `match_chunks` function.

### The four tables, and why each exists

| Table | Why it exists |
|---|---|
| `documents` | The original pasted text, kept whole. Never searched — it is the human-readable record of what you ingested. |
| `chunks` | **The table RAG actually reads.** Each row is a slice of a document plus its embedding. |
| `conversations` | One row per chat session, so messages can be grouped. |
| `messages` | The turn-by-turn history, so a follow-up like "what about the second one?" has something to resolve against. |

### `vector(1536)` — the number that is welded to the model

The `chunks.embedding` column is declared `vector(1536)` because
`text-embedding-3-small` outputs exactly 1536 numbers. This is not a tuning
parameter. **Changing the embedding model means altering the column type AND
re-embedding every existing chunk** — old vectors cannot be converted, because
they describe positions in a different coordinate space. This is why we verified
the model was still current *before* creating the schema (see "Model check"
below) rather than after ingesting anything real.

### Why HNSW and not ivfflat

```sql
create index chunks_embedding_idx
  on chunks using hnsw (embedding vector_cosine_ops);
```

Both are approximate-nearest-neighbour indexes. The practical difference for us:
**HNSW builds on an empty table; ivfflat needs existing rows to train on.** Since
we created the schema before ingesting anything, ivfflat would have failed or
built a useless index. HNSW is also the current pgvector recommendation.

### `match_chunks` — why the search lives in SQL

Vector search is a SQL operation, so it lives in a Postgres function and is
called from Node via `.rpc()`. Three things in it are worth reading closely:

```sql
1 - (c.embedding <=> query_embedding) as similarity
...
order by c.embedding <=> query_embedding   -- ascending distance
```

- **`<=>` is pgvector's cosine distance operator.** `0` means the two vectors
  point in identical directions; `2` means opposite.
- **`1 - distance` flips it into a similarity score** where higher is better,
  which is the more intuitive direction and what the UI will display.
- **Ordering by distance ascending, not similarity descending.** These produce
  *identical results*, but only the first one can use the HNSW index. Write it
  backwards and Postgres silently falls back to scanning every row — correct
  answers, quietly wrong performance. Nothing warns you.
- **`min_similarity` is the "do I actually know this?" gate.** Without it, vector
  search *always* returns its N nearest chunks, even for a question with nothing
  to do with your documents. Those irrelevant chunks then get pasted into the
  prompt as though they were relevant.

### The RLS detour — and a real lesson

Running the script triggered a Supabase warning: *"This query creates tables
without enabling Row Level Security."* This was anticipated (`risks.md` § R-2) —
`create table` in the SQL editor does not enable RLS, unlike the dashboard's
table editor.

**Decision: enable RLS, write no policies.** It costs the POC nothing, because
`service_role` bypasses RLS anyway. What it buys is that the tables are *not*
wide open if the `anon` key ever leaks. RLS on with zero policies means `anon`
and `authenticated` can do nothing at all, and our server is unaffected. This is
recorded as an amendment to D-006 in `decisions.md`.

**What actually happened, and the lesson:** the first run reported success, but
`pg_tables.rowsecurity` still read `false` — the SQL editor was still holding the
pre-amendment copy of the file, so the `alter table` lines never ran. Running the
four `alter` statements separately fixed it, and all four tables now report
`true`.

> **The lesson is bigger than RLS: "the command succeeded" is not the same as
> "the effect happened."** Verify the state, not the exit code. This is the exact
> shape of every failure in `risks.md` § R-3, where the whole danger is that
> nothing errors.

---

## 0.6 — `pgvector` verified · done

**What was done:** verified *functionally* from Node rather than with the
`select * from pg_extension where extname = 'vector'` query in the roadmap.

**Why the substitution.** Supabase's HTTP layer (PostgREST) cannot query Postgres
system catalogs, so that particular query cannot be run from our code. Instead,
Phase 1.2 inserts a `vector(1536)` value, reads it back, and searches it with the
`<=>` operator. **`<=>` does not exist unless the extension is installed**, so a
successful similarity search is strictly stronger evidence than the catalog row:
it proves the extension is not merely present but working, on the right column,
through the exact code path the app will use.

---

## 0.7 — Node project skeleton · done

**What was done:** `package.json` with `"type": "module"`, three dependencies
installed, `.gitignore` and `.env.example` written.

**Installed versions** (recorded in `techstack.md`):

| Package | Installed |
|---|---|
| node | 24.19.0 |
| express | 4.22.3 |
| @supabase/supabase-js | 2.116.0 |
| dotenv | 16.6.1 |

**`typeof fetch === 'function'` confirmed.** Node 18+ ships a global `fetch`,
which is the reason this project needs no HTTP library and no OpenAI SDK.

**Three dependencies, and what is deliberately absent:**

- **No LangChain / LlamaIndex.** They exist to hide chunking, embedding,
  retrieval and prompt assembly — the exact four things this project exists to
  expose. `RetrievalQAChain.fromLLM(...)` is one line and teaches nothing.
- **No `openai` SDK.** The two API calls are ~10 lines each written by hand, and
  writing them means seeing the actual request body going over the wire.
- **No TypeScript, no bundler, no build step.** A compile step between the code
  you read and the code that runs is precisely wrong for a project about
  understanding what runs.

**`.gitignore` contains `node_modules`, `.env` and `scratch/`** — written before
any commit exists, per R-1.

---

## Model check (Q-3 / R-8) — done before the schema

The planning docs named `gpt-4o-mini` and `text-embedding-3-small` on
2026-09-20, and model lineups move. Because the **embedding** model is welded to
`vector(1536)`, getting this wrong after ingesting real data would mean a schema
change plus a full re-embed.

**Checked against OpenAI's official deprecations page:** neither model is
deprecated or scheduled for shutdown. Community posts claiming an October 2026
shutdown of `text-embedding-3-small` are contradicted by OpenAI's own page.

**Conclusion:** both models stand, `vector(1536)` stands, Q-3 resolved.

---

# Phase 1 — Prove the two API calls

**Goal:** confirm every external dependency works *before* any pipeline exists to
confuse the diagnosis.

**Why this phase is not optional.** RAG fails quietly. When a retrieval result
looks wrong later, you want to already know — with certainty — that the embedding
call, the database write and the chat call are all fine, so the bug must be in
*your* logic. Debugging four unknowns at once is how a weekend disappears.

All three scripts live in `scratch/`, which is gitignored (Q-5's compromise:
keep them for debugging, don't commit them).

---

## 1.1 — `scratch/embed-test.js` · done

**What it does:** sends `"hello world"` to `POST /v1/embeddings` with raw `fetch`
and prints the result.

**Output:**

```
model      : text-embedding-3-small
dimensions : 1536
all numbers: true
tokens used: 2
```

**What "1536" proves — four things at once:**

1. The API key is valid (not a 401).
2. There is credit behind it (not a 429).
3. The network path to OpenAI works.
4. The model name is current (not a 404).

**What an embedding actually is.** 1536 floating-point numbers describing a
position in a 1536-dimensional space, arranged so that texts with similar
*meaning* land in similar directions. That is what makes semantic search
possible: *"How do I get my money back?"* and *"Refund policy"* share zero
keywords but sit close together. Keyword search cannot do that; this can.

**One detail worth noticing in the code:** `input` takes an **array**. That is
what will let the real pipeline embed every chunk of a document in a single HTTP
call instead of one call per chunk (F-3).

---

## 1.2 — `scratch/roundtrip-test.js` · done

**What it does:** the most important test in Phase 1. It embeds a sentence,
inserts it, reads it back, searches it, and deletes it.

**Output:**

```
embedded   : 1536 dims
document id: 1
chunk id   : 1
wire type  : string
parsed dims: 1536
all numbers: true
value drift: 3.59e-9
matches    : 1
  sim 1.0000 | The Q4 offsite is at Lake Tahoe and the budget cod
chunks left: 0 (cascade OK)
```

### What each line proves

**`wire type : string`** — PostgREST has no JSON type for `vector`, so it hands
the column back as the string `"[0.1,0.2,…]"`. **This is normal and is not the
bug this step hunts for.** What matters is that it parses into 1536 numbers
matching what went in. The actual failure mode being guarded against is an
embedding *stored* as text in the database, which makes search behave bizarrely
with no error anywhere (`risks.md` § R-3).

**`value drift: 3.59e-9`** — pgvector stores `float4` (single precision) while
JavaScript numbers are double precision, so a tiny rounding loss on storage is
expected and harmless at cosine-similarity scale. Worth knowing because it means
an exact-equality check against a stored embedding would fail.

**`sim 1.0000` — the strongest signal in the whole phase.** We searched for the
chunk using its *own* embedding. Cosine distance to itself is 0, so similarity is
1. Because `<=>` is a pgvector operator that only works on a genuine vector
column, that single number simultaneously proves:

- the `vector` extension is live (this is Phase 0.6's real verification),
- the column is a true `vector`, not text,
- the insert did not mangle or stringify anything,
- `match_chunks` is correctly defined and callable via `.rpc()`,
- the whole storage-and-search path works end to end.

**`chunks left: 0 (cascade OK)`** — deleting the `documents` row removed its
chunks automatically, via `on delete cascade` in the schema. This matters because
the success criterion for the entire project depends on it: *delete the document,
ask again, and the bot must no longer know the answer.* If chunks survived their
parent document, deleted documents would keep answering questions.

**It also proved the `service_role` key works.** RLS is now on, so the `anon` key
would have failed these writes with a policy error. They succeeded, which
confirms the right key is in `.env`.

---

## 1.3 — `scratch/chat-test.js` · done

**What it does:** one call to `POST /v1/chat/completions`.

**Output:**

```
model  : gpt-4o-mini-2024-07-18
reply  : A vector embedding is a numerical representation of an object...
finish : stop
tokens : 23 in + 31 out
```

**The concept this exists to make concrete:** `messages` is a plain array of
`{role, content}` objects, and **the model has no memory between calls.** Every
request is completely stateless. Everything the model knows on a given turn is in
that array and nowhere else.

That single fact is *why RAG works the way it does.* There is no special
"knowledge base" channel into the model. Retrieved chunks are not injected into
its brain — they are pasted into the prompt **as ordinary text**, exactly like
the user's question. That is the entire trick, and it is also why:

- the system prompt instructing it to refuse is doing real work,
- conversation history must be capped at ~6 messages, since the whole array is
  re-sent and **re-billed** on every single turn.

**`finish: stop`** means the model ended naturally rather than hitting a token
limit — worth knowing because a truncated answer would show `length` instead.

---

# Phase 2 — Ingest

**Goal:** the first half of the pipeline — paste text in, get searchable chunks
out. `paste → chunk → embed → store`.

**What exists after this phase:** four modules, one Express server, three
routes, ~330 lines. No UI; everything verified with `curl`.

---

## 2.1 — `src/chunker.js` · done

**What it is:** a pure function. `chunkText(text, size, overlap)` takes a string
and returns an array of strings. No imports, no `async`, no I/O.

**Why it is isolated like that.** Chunking is the step most people never look
at, and it decides retrieval quality more than the model does. Keeping it free
of dependencies means you can read it, run it and reason about it with no
network, no database and no API key involved.

### The mechanism, in one line

```js
const step = size - overlap;
for (let start = 0; start < clean.length; start += step) { ... }
```

**The difference between `size` and `step` *is* the overlap.** The window is
1000 characters wide but only advances 850 each time, so 150 characters of each
chunk are a repeat of the one before it. That is the whole trick.

### Why overlap exists at all

A hard cut can land mid-sentence and split a fact across two chunks, leaving
neither able to answer a question about it:

```
chunk 1: "...refunds are accepted within"
chunk 2: "30 days of delivery..."
```

Neither chunk alone is a good match for *"how long do I have to return
something?"* With overlap, the tail of chunk 1 is repeated at the head of chunk
2, so the sentence survives whole somewhere. The cost is duplicated storage and
embedding — about 15% here.

### Why the two sizes are what they are

- **Too small:** a chunk loses the context that gave it meaning. *"It must be
  returned within 30 days"* — returned where, by whom?
- **Too large:** one vector has to represent the entire chunk, so a chunk
  covering four topics points somewhere between all four and matches none of
  them well.

**Characters, not tokens** (D-007) — counting tokens needs a tokenizer
dependency, and ~4 characters ≈ 1 token is close enough for sizing.

### Verified

Ran it against a 6,999-character document where every sentence is numbered, so
the overlap is readable rather than theoretical:

```
chunks : 9  | estimate: 9
sizes  : 1000 x 8, then 199
chunk0 tail : "...sentence-030 ... sentence-035 filler "
chunk1 head : "...sentence-030 ... sentence-035 filler "
identical   : true
```

Edge cases all behave: empty string and whitespace-only return `[]`, exactly
1000 characters gives 1 chunk, 1001 gives 2, and an `overlap >= size` throws
immediately rather than looping forever — that combination makes the window
never advance, which would hang the server.

`estimateChunkCount()` is the same arithmetic in closed form, exported so the
admin page can show the count live **as you type**, before anything is sent
(screens.md § S-2). It matched the real count exactly.

### One deliberate wart

A document whose length lands just past a chunk boundary produces a short final
chunk that is mostly duplicate (the 199-character tail above is an example).
Smarter chunkers avoid this. Ours does not, on purpose — Phase 5 is about
feeling these limits rather than being protected from them.

---

## 2.2 — `src/openai.js` · done

**What it is:** the only two HTTP calls this project makes to OpenAI, written
with `fetch` (D-002). This module knows nothing about chunks, documents or
prompts — it takes text and returns vectors, takes messages and returns a
string.

### `embed(texts)` — one call, not N calls

`input` accepts an **array**, so a 40-chunk document is one HTTP request rather
than forty (F-3). This matters far more for latency than for money: the cost is
identical either way, but forty sequential round trips would make ingest
roughly 40x slower.

**The subtle bug this code avoids:** the response is
`{ data: [{ index, embedding }, ...] }`. OpenAI documents that `data` comes back
in input order — but it also gives every item an explicit `index`. We sort by
that index rather than trusting the array order. If a response ever came back
reordered, trusting order would pair every chunk with the wrong vector, and the
result would be a knowledge base that retrieves confidently and wrongly with no
error anywhere. Cheap insurance against the exact class of failure in R-3.

**Where the project's #1 constraint lives.** Both the documents and the
questions are embedded by this one function, reading one env var. That is what
guarantees they use the same model. Vectors from different models describe
positions in unrelated coordinate spaces, so comparing them produces
plausible-looking similarity scores that mean nothing — and nothing errors
(D-004).

### `chat(messages)`

One request, one complete answer — no streaming in the MVP (D-010).
`temperature: 0.2`, because the task is *"read this context and report what it
says"*, which wants faithfulness rather than invention.

### Error mapping

The two failures you will actually hit get their own sentences:

| Status | Message |
|---|---|
| 401 | OpenAI rejected the API key — check `OPENAI_API_KEY` in `.env` |
| 429 | Out of OpenAI credits or rate limited |
| 404 | OpenAI does not recognise that model name |
| 5xx | OpenAI is having a problem on their end |

The original error text from OpenAI is appended, never swallowed, and the
upstream status is attached to the error object as `.status` so `server.js` can
map it. **No retries, no backoff** (`architecture.md` § 9) — retry logic hides
exactly the failures you want to see while learning, and a loop around a paid
API call is the one genuine way to burn credit fast.

---

## 2.3 — `src/supabase.js` · done

**What it is:** one configured client, exported. That is the entire file.

No query logic lives here, which means every database call in the project is
visible at its call site in `rag.js` rather than hidden behind a wrapper.

`persistSession: false` and `autoRefreshToken: false` because there is no user
session — this is a server talking to a database, not a browser talking to an
auth provider.

---

## 2.4 — `src/rag.js` · `ingestDocument()` · done

**What it is:** the ingest pipeline, written to read top-to-bottom like the
flowchart in `architecture.md` § 3.1. No `req`, no `res`, no status codes — it
throws, and `server.js` decides what that means to a browser.

### The four steps

1. **Chunk first**, before touching the database or the network. If the text
   produces nothing, there is no point creating a row.
2. **Insert the `documents` row** — we need its id before chunks can reference it.
3. **Embed every chunk in one call.**
4. **Insert all the chunk rows**, each with its `chunk_index` and vector.

### The `catch` block is the interesting part (R-7)

After step 2 the `documents` row **exists**. If embedding then fails, you are
left with a document that appears in the admin list, has zero chunks, can never
be retrieved, and gives no indication why. So the `catch` deletes the document
row and rethrows.

**This is cleanup, not a transaction.** `supabase-js` speaks HTTP via PostgREST,
so there is no `BEGIN`/`COMMIT` to wrap the sequence in. Deleting the document
cascades to any chunks that did land, so the same three lines work whether the
failure happened before or after the chunk insert.

### The two supporting reads

**`listDocuments()`** uses PostgREST's `chunks(count)` aggregate, which counts
the related rows **without fetching them**. That is deliberate: each embedding
is ~6 KB, and the admin list needs none of them. A document showing 0 chunks is
the R-7 orphan, and the UI will badge it — a symptom you can see beats one you
cannot.

**`deleteDocument(id)`** deletes only the document. The chunks go with it via
`on delete cascade` in the schema, enforced by Postgres, so there is no second
delete to write. This is the half of the project's success criterion that proves
retrieval is real: *delete the document, ask again, and the bot must stop
knowing the answer.*

---

## 2.5 — `server.js` · done

**What it is:** routes, validation, static files, and the single place where an
error becomes an HTTP status code. No business logic.

### Fail fast on missing config

Five required environment variables are checked at boot; a missing one exits
with a message naming it. **A missing key should be a one-line error at startup,
not a confusing 401 twenty minutes later** while you are debugging something
else (`architecture.md` § 8).

### The `route()` wrapper — an Express 4 detail worth knowing

```js
const route = (handler) => (req, res, next) => handler(req, res).catch(next);
```

Express 4 does **not** catch errors thrown inside `async` route handlers. Without
this wrapper, a throw inside a route leaves the request hanging until it times
out, with no response and no error — a genuinely confusing failure. Express 5
fixed this; we are on 4 deliberately, because that is the version every tutorial
and Stack Overflow answer you will hit matches (D-009).

### Validation at the boundary

`title` non-empty, `content` non-empty, `content` under 100,000 characters,
`:id` a positive integer. The pipeline assumes its input is already sane — that
separation is why `rag.js` has no defensive checks cluttering it.

### One place for error to status

```
401 or 429 from OpenAI  -> pass through unchanged
5xx from OpenAI         -> 502 (their problem, surfaced as a gateway failure)
everything else         -> 500
```

The real message always reaches the client. No swallowing, no generic "something
went wrong". This is a local learning POC — the message is going to *you*.

---

## 2.6 — Verified with curl · done

No UI yet, on purpose. Everything below was checked against the running server.

### The happy path

A 2,607-character invented handbook (facts no model could know: a "Quiet Hour"
of 13:40–14:40, a Bay 3 freezer at −68°C, a 400-day chemical sample retention):

```
POST /api/documents -> 201
{"id":4,"title":"Northwind Labs Operations Handbook","chunkCount":3}

[ingest] 2607 chars -> 3 chunks
[ingest] embedded 3 chunks, 1536 dims each
```

In the database:

```
chunk 0 | len 1000 | dims 1536
chunk 1 | len 1000 | dims 1536
chunk 2 | len  907 | dims 1536
overlap between chunk 0 and 1 identical: true
```

**F-2 confirmed:** multiple chunks, and text at a boundary appears in two of
them. **F-1 confirmed:** every chunk row has a populated 1536-dimension
embedding.

`GET /api/documents` returned the document with `chunkCount: 3`.

### The failure paths

| Case | Result |
|---|---|
| Empty title | 400 · "A title is required" |
| Whitespace-only content | 400 · "Document content is required" |
| 100,001 characters | 400 · naming both the size and the limit |
| Delete id 999999 | 404 · "No document with id 999999" |
| Delete id `abc` | 400 · "Invalid document id" |

### R-7, deliberately triggered

Forced the embedding call to fail *after* the documents row was inserted, by
pointing the model env var at a name that does not exist:

```
[ingest] "R-7 rollback probe": 37 chars -> 1 chunks
[ingest] failed after creating document 3 - cleaning up
threw as expected: OpenAI does not recognise that model name (HTTP 404)
documents before: 1
documents after : 1
orphan rows left: 0 (rollback OK)
```

**This is the test that matters most in Phase 2**, because a broken rollback
produces no error — just a document that quietly never works.

### The cascade

```
chunks for document 2 before delete: 3
DELETE /api/documents/2 -> 200 {"deleted":true}
chunks for document 2 after  delete: 0 (cascade OK)
```

---

# Phase 3 — Query

**Goal:** the second pipeline. `question → embed → search → prompt → answer`.

This is where RAG stops being plumbing and starts being the thing itself.

---

## 3.1 — Reading real similarity scores · done

**What was done:** before tuning anything, ran `scratch/score-probe.js` — eleven
questions against the Northwind handbook with `min_similarity: 0`, so **nothing
was filtered out** and the whole range of scores was visible.

**Why this order matters.** The roadmap is emphatic: measure, then tune. A
threshold picked from a blog post is a number you cannot defend. A threshold
picked from your own corpus is one you can.

### What came back

| Kind of question | Example | Top score |
|---|---|---|
| Direct hit | "What time is the Quiet Hour?" | **0.536** |
| Direct hit | "What temperature does the Bay 3 freezer run at?" | 0.462 |
| Paraphrased | "Why cannot I use the centrifuge in the early afternoon?" | 0.446 |
| Paraphrased | "Can a candidate on a tour walk into Bay 7?" | 0.401 |
| **Exact identifier** | "extension 4417" | **0.284** |
| Same domain, absent fact | "policy on laboratory safety goggles?" | **0.427** |
| Off topic | "What is the capital of France?" | 0.039 |
| Off topic | "How do I bake sourdough bread?" | 0.076 |
| Off topic | "Explain the offside rule in football." | 0.099 |

### Three findings, each worth more than the number itself

**1. The gap is enormous.** The highest off-topic score is 0.099. The lowest
genuine hit is 0.284. Nothing at all lands between them. Semantic distance
between "questions about this document" and "questions about anything else" is
not subtle — which is why a threshold works at all.

**2. Vector search is bad at exact tokens.** "extension 4417" scored **0.284** —
worse than a vague paraphrase — even though the exact string is in the document.
Embeddings encode *meaning*, and a phone extension has almost none: the digits
4417 mean nothing semantically, so there is little for the model to encode.

> This single row is the entire argument for **hybrid search** (post-MVP #2):
> run a Postgres full-text query alongside the vector query and merge the
> results. Keyword search would score "extension 4417" at the top instantly.
> Vectors are good at meaning and bad at identifiers; keywords are the reverse.

**3. A threshold cannot catch everything — and this is the important one.**
"What is the policy on laboratory safety goggles?" scored **0.427**, squarely in
direct-hit territory. The handbook says **nothing** about goggles. It scored
high because it is the same domain, the same vocabulary, the same register —
a lab-safety question against a lab-safety document.

**No threshold rejects that.** Raise it above 0.427 and you would also reject
every real paraphrase. This is precisely why D-008 describes the short circuit
as *belt and braces* rather than the defence: the second layer, the system
prompt's refusal instruction, is what actually catches this case. Both were
tested in 3.6 below, and each caught a different question.

---

## 3.2 — Tuning `MIN_SIMILARITY` · done · **0.30 → 0.25**

**The planned value was 0.30.** The measurements say that is wrong — it sits
*above* the "extension 4417" score of 0.284, so the system would have refused a
question it demonstrably has the answer to. A false refusal is the quieter of
the two failure modes and the easier to never notice.

**0.25 was chosen** because it sits in the empty gap: 2.5× above the highest
off-topic score (0.099) and comfortably below the weakest true positive (0.284).

```
0.00      0.099          0.25    0.284              0.54
 |----------|--------------|-------|-----------------|
   off-topic          THRESHOLD   weakest real hit  best hit
              <-- empty -->
```

**Q-1 resolved.** The constant carries the measurements in a comment above it,
so the reasoning survives even if the number is later changed.

**The honest caveat:** this was measured on one document and three chunks. The
number is corpus-dependent, and `scratch/score-probe.js` was kept so it can be
re-measured when the documents change.

---

## 3.3 — `buildPrompt()` · done

**What it is:** the function frameworks hide. Twenty lines that assemble the
array sent to the model.

```js
[
  { role: 'system', content: rules + '\n--- CONTEXT ---\n' + chunks + '\n--- END CONTEXT ---' },
  ...history,                       // last 6, oldest first
  { role: 'user', content: question }
]
```

**Read that and the magic disappears.** The retrieved chunks are pasted into the
system message **as plain text**. There is no special knowledge-base channel
into the model, no fine-tuning, no injection into its weights. It is characters
in a string. That is the entire trick.

Three things in it are doing real work:

1. **The context is text.** Chunks are numbered `[1]`, `[2]`, `[3]` so the model
   can refer to them, and fenced with `--- CONTEXT ---` markers so it can tell
   where your data stops and the conversation begins.
2. **The refusal instruction.** Without *"answer using ONLY the context"* and an
   exact string to reply with, the model happily answers from training data and
   you cannot tell the two apart from the outside. Phase 5.5 removes this line
   on purpose to watch it happen.
3. **History is capped at 6.** The entire array is re-uploaded and **re-billed**
   on every single turn, so uncapped history makes cost grow with the square of
   conversation length (D-011).

---

## 3.4 — `answerQuestion()` and `POST /api/chat` · done

The seven steps, in the order the code runs them:

1. **Find or create the conversation** — created lazily on the first message,
   so a browser that has never chatted sends no `conversationId` and gets one back.
2. **Load recent history** — *before* saving this turn, or the question would
   appear in its own context.
3. **Embed the question** — through the same `embed()` as ingest.
4. **Vector search** via `.rpc('match_chunks')`.
5. **Short circuit** if nothing cleared the threshold.
6. **Build the prompt and ask.**
7. **Save both messages; return the answer and its sources.**

### Two details worth knowing

**History is ordered by `id`, not `created_at`.** Both messages in a turn are
written in the same insert, so their timestamps can be identical to the
millisecond — which would leave their order undefined and could feed the model
an answer before its question. `id` is monotonic and cannot tie.

**Document titles need a second query.** `match_chunks` returns `document_id`
but not the title, and the sources panel needs a human-readable label. One
extra `select` on `documents` is simpler than joining inside the SQL function,
and it is what makes a source read *"Northwind Labs Operations Handbook · 0.552"*
rather than *"document 5"*.

### Where the project's #1 constraint is enforced

The question is embedded by the **same `embed()` function reading the same env
var** as the documents were. That is not a coincidence to be maintained by
discipline — it is structural. If the two ever used different models, the
vectors would describe positions in unrelated coordinate spaces, the similarity
numbers would still look perfectly reasonable, and **nothing would error**
(D-004, R-3).

---

## 3.5 — Message persistence · done

Both messages of a turn go in as one insert. The conversation row is created on
the first message of a session.

**One deliberate deviation from the plan.** The flowchart in `architecture.md`
§ 3.2 shows the "save messages" step only on the *answered* branch — the refusal
path returns directly. This implementation **saves refusals too**, because a
transcript with holes in it would make a later follow-up resolve against the
wrong turn:

```
user:      What is the capital of France?
assistant: I don't know based on the documents I have.   <- if this were missing,
user:      What about the second one?                        "the second one" would
                                                             point at the wrong turn
```

Cost is two rows. Recorded in `status.md` rather than left as a silent
difference from the design.

---

## 3.6 — The short circuit, and proof both layers work · done

When `match_chunks` returns nothing above the threshold, the refusal is returned
**directly — OpenAI is never called** (D-008). Faster, free, and it removes any
chance of the model ignoring its instructions.

### Both layers, caught on camera

Two questions, two different mechanisms, identical output to the user:

```
[query] "What is the capital of France?"                 -> 0 chunks
                                            (no [openai] line — never called)

[query] "What is the policy on laboratory safety goggles?" -> 3 chunks  0.427 0.368 0.329
[openai] chat: 673 in + 10 out              (called, and the MODEL refused)
```

**This is the clearest thing to come out of Phase 3.** The first question was
rejected by the *threshold*, before any money was spent. The second sailed past
the threshold at 0.427 and was rejected by the *prompt*. Remove either layer and
one of these two questions gets a wrong answer.

Note the token counts: the refused-by-prompt question still cost 673 input
tokens, because the chunks were retrieved and pasted in before the model
decided it could not use them. The short circuit exists to avoid exactly that.

---

## Verification — what was actually run

### A grounded answer with sources

```
Q: What are the exact hours of the Quiet Hour and why does it exist?

A: The Quiet Hour is observed daily between 13:40 and 14:40 local time. It
   exists because the building shares a foundation with the Kessler
   Seismograph Annex next door, and vibration during the annex's daily
   calibration window corrupts their readings.

sources: 3
  0.552  Northwind Labs Operations Handbook  "ended. The Quiet Hour exists because..."
  0.459  Northwind Labs Operations Handbook  "Northwind Labs — Internal Operations..."
  0.304  Northwind Labs Operations Handbook  "n automatic alert is sent to the on-call..."
```

Both facts are invented and appear nowhere outside the pasted document. **F-7
and F-8 confirmed.**

### Conversation memory (F-9)

```
turn 1  Q: What colours are the visitor badges and what does each one mean?
        A: green for vendors, amber for auditors, and violet for prospective staff.

turn 2  Q: Which of THOSE may not enter Bay 7?          <- no noun at all
        A: Violet badge holders may not enter Bay 7 under any circumstances.
```

Turn 2 has no subject of its own. It resolves only because the previous turn was
re-sent in the `messages` array. **F-9 confirmed.**

### An observed limitation, reported honestly

```
turn 3  Q: And what is the escort ratio for THAT group?
        A: The escort ratio for auditor groups is one to one.
```

**This answer is arguably wrong.** "That group" should refer to the violet-badge
holders established in turn 2, whose ratio is one staff member per three
visitors. The model latched onto the *auditor* exception instead, because that
is the clause in the source sentence that actually names a ratio.

Retrieval was correct — the right chunk was found and supplied. The failure is
in the model's pronoun resolution, not in the pipeline. It is exactly the kind
of thing you only notice when the sources panel lets you check the answer
against the source. Worth revisiting in Phase 5.

### The success criterion — the one that matters

```
BEFORE  Q: What temperature does the Bay 3 freezer run at?
        A: The sample freezer in Bay 3 operates at minus 68 degrees Celsius.
        sources: 3

        DELETE /api/documents/4  ->  {"deleted": true}

AFTER   Q: What temperature does the Bay 3 freezer run at?     (identical question)
        A: I don't know based on the documents I have.
        sources: 0
        [query] ... -> 0 chunks          (and no [openai] line: never called)
```

**This round trip proves all four hard parts at once:** ingestion worked, the
question and the documents are in the same embedding space, retrieval found the
right chunk, and the prompt grounded the answer instead of letting the model
improvise. The "after" half also proves the cascade deleted the chunks, not just
the document row.

### Validation

| Case | Result |
|---|---|
| Whitespace-only message | 400 · "A message is required" |
| 2,001-character message | 400 · naming the size and the limit |
| `conversationId` sent as a number | 400 · "conversationId must be a string" |

`MAX_MESSAGE_LENGTH = 2000` was added at the route boundary. It is not in the
plan, but a question is embedded as a single unit, and anything much longer is a
document pasted into the wrong box.

---

# Phase 4 — The UI

**Goal:** everything that already worked over `curl`, usable in a browser.

**What exists after this phase:** five files in `public/` (~870 lines including
CSS), one new API route, and zero new dependencies. Native HTML, native DOM, no
framework, no bundler, no build step.

---

## 4.0 — The route that was missing · done

`screens.md` § S-2 says clicking a document row expands it to show its chunks.
The route table in `architecture.md` § 5 never lists a route that would return
them. That gap was flagged at the end of Phase 3 and closed here:

```
GET /api/documents/:id/chunks  ->  [{ id, chunk_index, content }]
```

`getChunks()` deliberately does **not** select the `embedding` column. It is
~6 KB per chunk, and a screenful of floats tells you nothing you could act on.

---

## 4.1 — `admin.html` + `admin.js` · done

### The live chunk estimate, and a small piece of design paying off

The admin page shows `1,204 characters · ≈ 2 chunks` as you type. The obvious
way to build that is to copy `CHUNK_SIZE` and `CHUNK_OVERLAP` into the frontend
— and then watch them silently drift out of step with the server the first time
you tune one in Phase 5.

Instead, `server.js` serves the real module to the browser:

```js
app.use('/chunker.js', express.static('src/chunker.js'));
```

and `admin.js` imports it:

```js
import { estimateChunkCount, CHUNK_SIZE, CHUNK_OVERLAP } from './chunker.js';
```

**The same file now runs unchanged in Node and in the browser.** That is only
possible because `chunker.js` is pure — no imports, no I/O, no `process`, no
`fetch`. Architecture chose that constraint for readability; here it pays a
second dividend. The estimate is not an approximation of what the server will
do; it is the identical arithmetic with the identical constants.

### Expanding a row

Clicking a document title fetches its chunks **lazily** — only on first expand,
never on page load — and renders each one with its index and length. Below them:

> *The last 150 characters of each chunk are repeated at the start of the next
> one — that is the overlap.*

Reading your own text sliced up, and seeing the repeat at each boundary, is what
turns chunking from a paragraph in a document into something you have seen.

### The `⚠ 0 chunks` badge

A document with zero chunks is the R-7 orphan: visible in the list, impossible
to retrieve, with nothing to explain why. Ingest now cleans up after itself so
this should never appear — the badge stays anyway, because a symptom you can see
beats one you cannot.

---

## 4.2 — `index.html` + `app.js` · done

### `conversationId` is the entire client-side state

```js
let conversationId = null;
```

That is all the browser remembers. The transcript lives in Postgres, and the
server re-sends the last six messages to the model on every turn. Refreshing the
page starts a new conversation, which is deliberate — listing past conversations
is on the out-of-scope list.

### Enter versus Shift+Enter

The composer is a `<textarea>`, not an `<input>`, precisely so `Shift+Enter` can
insert a newline while `Enter` alone sends (`screens.md` § S-1). It grows with
its content up to a max height in the stylesheet.

### The two frontend rules, enforced

**`textContent`, never `innerHTML`.** Every string that came from the server or
from the model goes into the DOM through `textContent`. Two of those strings are
attacker-influenced in any real deployment: the model's output, and the document
text you pasted in. `textContent` cannot execute anything, and it removes the
entire question. *Verified: zero occurrences of `innerHTML` in `public/` outside
of comments.*

**No markdown rendering** (`mvp.md`). Newlines are handled by CSS
(`white-space: pre-wrap`), not by parsing. If the model emits `**bold**` you see
the asterisks — correct for the MVP.

*Verified: zero `console.log` left in committed frontend code.*

---

## 4.3 — The sources panel · done

A `<details>` element under every answer, collapsed by default, reading
`▸ 3 sources`. Expanded, each source is a card:

```
Northwind Labs Operations Handbook                        0.552
ended. The Quiet Hour exists because the building shares…
```

Clicking a chunk toggles it between two clamped lines and its full text.

**Three decimal places, not two.** The difference between 0.42 and 0.45 is the
difference between a good match and a mediocre one. Rounding that away throws
out the signal you most want while tuning.

**When nothing matched**, the panel is still there and reads *"No matching
chunks above the similarity threshold."* That is a success state, not an error
— it is the system correctly declining — and saying so is what stops it looking
like a bug.

**Why this is a feature and not a debug toggle (D-012):** it is the only way to
distinguish *"the bot read my document"* from *"the model happened to know
this."* Without it, the project's success criterion is unverifiable. It already
earned its place in Phase 3, when it was the sources panel that revealed the
turn-3 pronoun answer was drawn from the right chunk but the wrong sentence.

---

## 4.4 — States and errors · done

Every state in `screens.md` is implemented:

| State | What you see |
|---|---|
| Empty, KB has documents | "Ask a question about your documents." |
| Empty, KB is empty | "Your knowledge base is empty — add a document first" + a link |
| Loading | User message appears at once; assistant bubble reads "Searching the knowledge base…"; input and Send disabled |
| Success | Answer + collapsed sources, scrolled to bottom |
| No relevant context | The refusal, with the "no matching chunks" sources panel |
| OpenAI 429 | "out of credits or rate limited", **with a Retry button** |
| OpenAI 401 | "OpenAI rejected the API key — check .env" |
| Server unreachable | "Cannot reach the server. Is `node server.js` running?" |

**The user's message survives an error.** It stays in the transcript with a
Retry button beside the failure, rather than vanishing along with whatever you
typed.

**The empty-knowledge-base check matters more than it looks.** With no documents
loaded, every question returns the refusal — which looks completely broken if
you do not know why. One `GET /api/documents` on page load turns a mystery into
a sentence.

---

## 4.5 — `style.css` · done

250 lines, hand-written, CSS custom properties for the palette. No framework,
no preprocessor. The layout is a flex column with a scrolling transcript and a
pinned composer.

---

## Verification — what was actually checked

**Static assets**, all served with the right content type:

```
/              200  text/html
/admin.html    200  text/html
/style.css     200  text/css
/app.js        200  application/javascript
/admin.js      200  application/javascript
/chunker.js    200  application/javascript     <- the shared module
```

**Every endpoint the UI calls:**

```
GET  /api/documents             -> 1 document, 3 chunks
GET  /api/documents/:id/chunks  -> 3 chunks
POST /api/chat                  -> 3 sources, correct grounded answer
GET  /api/conversations/:id/messages -> 4 messages
```

**Code checks:** both frontend modules parse as ES modules; no `console.log`
anywhere in `public/`; no `innerHTML` outside comments.

**Verified by the user, in a real browser:** the full walkthrough in
`status.md` — both pages, the sources panel, the live chunk estimate, expanding
chunks, delete, and the success criterion done entirely through the UI with no
curl. Confirmed working 2026-09-20.

---

## A structural limitation found while testing Phase 4

This is the most interesting thing to come out of the phase, and it is not a bug
in the code.

```
turn 1  Q: Who signs off on a 5000 credit equipment request?
        A: The floor supervisor and the Operations Director.        [3 sources]

turn 2  Q: When did they join?
        A: I don't know based on the documents I have.
        [query] "When did they join?" -> 0 chunks
```

**The answer is in the document.** It says Marisol Venn "joined Northwind Labs
in the spring of the third fiscal cycle." So why nothing?

Because **retrieval embeds the raw question and nothing else.** "When did they
join?" has no nouns, no domain vocabulary, no proper names — embedded on its
own it is a vector pointing at nothing in particular, and it scored below the
threshold against every chunk.

The conversation history *is* sent to the model. It is **never sent to the
retriever**. Look at the pipeline and you can see exactly why:

```
history -----------------------------> buildPrompt -> chat model   ✓ has context
question -> embed -> match_chunks ----> buildPrompt                ✗ no context
```

Contrast with turn 2 of the Phase 3 test, *"Which of those may not enter Bay
7?"*, which worked — because "Bay 7" is a strong retrieval anchor all by itself.
The difference between the two is not the pronoun; it is whether the question
contains anything worth searching for.

**The standard fix is query rewriting:** a cheap model call that turns
*"When did they join?"* plus the history into *"When did Marisol Venn join
Northwind Labs?"*, and you retrieve on that instead. It is explicitly post-MVP,
and the naive version is exactly what you need to feel first — which is the
whole argument of D-007 applied to a different knob.

---

# Phase 5 — Understand it

**Goal:** turn each knob to its extremes and watch what breaks. This phase is
the deliverable; Phases 0–4 exist to make it possible.

**The full measured findings are in [`notes.md`](./notes.md).** This section
records how the experiments were run and what changed as a result.

---

## Method

Each configuration ran in a **fresh Node process** via `scratch/experiment.js`,
because the knobs are module constants — a long-running process would keep
serving the first value it imported and every result after the first would be a
lie.

`src/chunker.js` and `src/rag.js` were copied to `scratch/*.bak` before the
first edit and `diff`-verified **byte-identical** after the last restoration.
A post-restore baseline run reproduced the original numbers exactly, which is
the check that actually proves nothing was left behind.

Four questions were used throughout: a direct fact, a two-part question needing
two separate sentences, a same-domain question whose answer is **absent** from
the corpus, and an off-topic question.

---

## 5.1 and 5.2 — chunk size · done

| | 300 | **1000** | 4000 |
|---|---|---|---|
| Chunks | 17 | 3 | **1** |
| `direct` top score | **0.726** | 0.462 | 0.365 |
| `absent` top score | 0.427 | 0.427 | **0.424** |
| Input tokens, 3 answers | **1,198** | 2,026 | 1,807 |

**The roadmap predicted 300 would be worse. It was better** — higher scores and
40% cheaper. A small chunk about exactly one thing produces a vector pointing
exactly at that thing; a 1000-character chunk covering three topics is pulled
toward their average.

**4000 produced the clearest single result of the phase:** at that size the
whole document is one chunk, and the question the corpus *cannot* answer
(0.424) outscored the one it *can* (0.365). The ranking stopped measuring
"does this contain the answer" and started measuring "is this vaguely about
laboratories."

**A knob changed the meaning of another knob.** `CHUNK_OVERLAP` stayed at 150
while size dropped to 300, silently taking overlap from 15% of a chunk to 50%.
Half the corpus stored and embedded twice, from editing a different constant.

---

## 5.3 — `MIN_SIMILARITY` → 0 · done

**Expected nonsense answered with a straight face. Got nonsense retrieved and
then refused anyway.**

```
Q: What is the capital of France?
   chunks: 3   scores: 0.042  0.006  0.006   671 input tokens spent
   A: I don't know based on the documents I have.
```

Three lab-handbook chunks were pasted in as context for a question about France,
and the model read them, found nothing, and followed its instruction.

**This reframed the whole design for me.** The threshold is a **cost gate**, not
a correctness gate — it saves ~671 tokens and a round trip per unanswerable
question. D-008 calls the short circuit "belt and braces"; the braces turn out
to be doing nearly all the work.

---

## 5.4 — `MATCH_COUNT` 1 vs 20 · done

Run against the 17-chunk corpus so that 20 means something.

| | 1 | 5 | 20 |
|---|---|---|---|
| Total input tokens | **424** | 1,198 | **2,257** |
| `two-part` correct | **NO** | yes | yes |

**7× the tokens for answers that were no better** — the chunks at 0.256–0.29
contributed nothing and were billed in full.

### The hallucination

At `MATCH_COUNT = 1`:

> "The Quiet Hour is observed daily between 13:40 and 14:40 local time.
> **It exists because the building requires a period of reduced noise and
> activity.**"

The first sentence is correct. The second is **invented** — the real reason is
the Kessler Seismograph Annex sharing a foundation. The single 300-character
chunk held the hours but not the reason, and the model completed the pattern
rather than admitting the gap.

**The grounding instruction was present and did not stop it.** "Use ONLY the
context" is strong when *nothing* relevant is retrieved and much weaker when
*part* of the answer is there — the model treats the missing half as something
to fill in. Nothing errored; same status code, same confident tone.

**One click on the sources panel shows the reason is not in the chunk.** This is
D-012 earning its keep: without visible sources this is undetectable unless you
already know the document by heart.

---

## 5.5 — Removing the grounding instruction · done

With the threshold still at 0.25, the `absent` question degraded from an exact
refusal to a hedge that began recommending other places to look.

With the threshold **also** at 0 — both guards off, which is what a naive
implementation looks like:

```
Q: What is the capital of France?     scores: 0.042 0.006 0.006
A: The capital of France is Paris.

Q: How do I bake sourdough bread?     scores: 0.076 0.067 0.062
A: [a complete 400-word recipe — ingredients, autolyse, bulk fermentation,
    shaping, proofing, 450°F in a Dutch oven]
```

**A lab-handbook chatbot produced a sourdough recipe while reporting three
chunks of a laboratory operations handbook as its sources.**

The retrieval scores were right there — 0.076 — saying nothing matched. The
system had everything it needed to refuse and refused nothing, because the
instruction to refuse was the only thing that had ever been doing that job.

Both lines were restored and verified immediately afterwards.

---

## 5.6 — What it cost · done

| | Approximate |
|---|---|
| Chat input tokens | ~26,000 |
| Chat output tokens | ~2,000 |
| Embedding tokens | ~6,000 |
| **Total for the entire project** | **under $0.01** |

`costs.md` predicted "well under $1 of the $5 minimum" and was, if anything,
pessimistic by two orders of magnitude.

**The cost intuition worth keeping:** output tokens cost 4× input, but input
dominates completely, because every question re-uploads ~670 tokens of
retrieved context. `MATCH_COUNT` and `CHUNK_SIZE` are the real cost levers in a
RAG system — not the model, and not the length of the question.

*(The authoritative figure is on OpenAI's usage dashboard; the numbers above are
summed from the token counts `chat()` logged on every call.)*

---

## 5.7 — `notes.md` · done

337 lines, every number measured on this build. It also absorbs the two findings
from earlier phases that belong with the rest: **retrieval has no memory**
(history reaches the generator, never the retriever) and **vector search is bad
at exact identifiers** (an exact quoted string scored below a vague paraphrase,
and very nearly caused a false-refusal bug at the originally planned threshold
of 0.30).

It closes with the question the phase exists to answer — why the question and
the documents must share an embedding model, and what happens if they do not.

---

## `README.md` · build instructions added

The repo layout in `CLAUDE.md` asks for a `README.md` with setup steps and how
to run. The existing one was the planning pitch, so the build sections were
**added above it rather than replacing it** — nothing was lost. It now covers
prerequisites, `.env`, running `schema.sql` (including the RLS warning and the
stale-paste trap), starting the server, stopping it on Windows, the five knobs,
and where each piece of code lives.

---

# Where the project stands

| | |
|---|---|
| **Phases complete** | **0, 1, 2, 3, 4, 5**, plus D-015 – D-019 |
| **Progress** | **100%** |
| **Code** | ~1,740 lines: ~690 backend, ~870 frontend, 86 SQL |
| **Documentation** | `notes.md` 337 lines, `whats-done.md`, the planning set |
| **Dependencies** | 3, as planned. Zero in the browser |
| **Success criterion** | **passes**, via curl and in the browser |
| **Total spend** | under $0.01 |
| **Blockers** | none |
| **Git** | initialised, 32 files, `.env` excluded and verified |

**All ten MVP features (F-1 – F-10) are built and verified.** Nothing on the
out-of-scope list was built.

---

## The three things worth remembering

**1. The two guards protect different things, and not the ones you would guess.**
`MIN_SIMILARITY` protects **cost** — removing it produced zero wrong answers,
just wasted tokens. The "use ONLY the context" line protects **correctness** —
removing it produced a sourdough recipe cited to a lab handbook. Tune the wrong
one when the bot starts inventing things and you will get nowhere.

**2. The grounding instruction is weaker than it looks.** It reliably stops the
model answering when *nothing* relevant is retrieved. It is much weaker when
*part* of an answer is present — at `MATCH_COUNT = 1` the model reported the
Quiet Hour's times correctly and invented its reason, with the instruction
fully in place.

**3. Retrieval quality is decided by chunking more than by the model.** Three
different chunk sizes moved the top similarity score from 0.365 to 0.726 on an
identical question, against an identical model, with identical code everywhere
else. At 4000 the ranking inverted entirely.

---

## Files

```
rag-chatbot-poc/
├── .env                 # filled, gitignored
├── .env.example         # committed, empty values
├── .gitignore           # node_modules, .env, scratch/
├── package.json         # "type": "module", 3 deps
├── schema.sql           # extension, 4 tables, 3 indexes, RLS, match_chunks
├── server.js            # 6 routes, validation, error mapping
├── src/
│   ├── chunker.js       # pure - runs in Node AND the browser
│   ├── openai.js        # embed() + chat(), raw fetch
│   ├── supabase.js      # the configured client
│   └── rag.js           # both pipelines, the 5 knobs
├── public/
│   ├── index.html       # S-1 chat
│   ├── admin.html       # S-2 knowledge base
│   ├── app.js           # chat logic, sources panel
│   ├── admin.js         # add / list / delete / expand
│   └── style.css        # hand-written
├── scratch/             # gitignored - the Phase 1 proofs, score-probe,
│                       #   experiment harness, .bak files, server.log
├── notes.md             # Phase 5 findings, measured
├── whats-done.md        # this file
└── README.md, status.md, architecture.md, mvp.md, screens.md,
    techstack.md, decisions.md, risks.md, costs.md, idea-intake.md,
    BUILD.md / CLAUDE.md
```

---

## Post-MVP: hybrid search (D-015) · done

Built on request after Phase 5. Three pieces:

- **`schema-hybrid.sql`** — a GIN index on `to_tsvector('english', content)`,
  a `to_or_tsquery()` helper, and `match_chunks_fts()`. Run once, idempotent.
- **`retrieve()` in `src/rag.js`** — runs both searches in parallel and merges
  them with Reciprocal Rank Fusion.
- **A `vector` / `keyword` / `both` badge** in the sources panel.

**Why RRF.** Cosine similarity and `ts_rank` cannot be compared — different
scales, different distributions. RRF discards both scores and fuses on rank
alone: `score = Σ 1/(60 + rank)`. A chunk both searches found gets two
contributions and rises. No weighting to tune.

**Why `to_or_tsquery`.** `plainto_tsquery` ANDs the terms, so "Who do I contact
on extension 4417?" becomes `contact & extens & 4417` — and the chunk saying
"reachable at extension 4417" has no "contact", so the AND matches nothing and
the exact case keyword search exists for is missed.

**Measured on a 19-chunk corpus, and the result is modest.** For four properly
phrased questions containing identifiers, hybrid changed **nothing** — vector
search already ranked the right chunk #1 or #2. The single clear win was a
**bare identifier typed alone**: `NL-220` was missed entirely by vector-only
(five chunks passed the threshold, none contained it) and rescued at rank #2 by
hybrid.

The 0.284 score that motivated this was measured on a **3-chunk** corpus with
nothing competing. The feature is cheap and additive — zero extra prompt tokens
— but its value scales with corpus size rather than being visible at this one.

---

## Post-MVP: query rewriting (D-016) · done

One cheap model call resolves a follow-up into a standalone search query before
embedding. The **search** uses the rewrite; the **answer** uses the user's
original words.

**Fixed the Phase 4 failure outright:**

```
BEFORE  "When did they join?"  -> 0 chunks -> refusal
AFTER   searched for "When did the floor supervisor and the Operations
        Director join?" -> 3 chunks -> correct answer naming Marisol Venn
```

**Cost, measured:** 3 rewrite calls across a 4-turn conversation, 409 in + 30
out, $0.000079 — **21%** on top of the answers, not the ~100% first estimated.
The rewrite prompt carries only the transcript; the answer prompt carries ~670
tokens of chunks. The real cost is one extra round trip of latency.

**No over-rewriting:** 2 of those 4 turns came back unchanged.

**And the pattern both post-MVP features confirm:** each fixed *retrieval* and
left *generation* alone. Hybrid search delivered the right chunk at rank #1 for
"Who do I contact on extension 4417?" and the model refused. Query rewriting
produced a perfect search query for "what is the escort ratio for that group?"
and the model still answered about the wrong group. **Once retrieval is good,
the remaining errors are prompt problems** — and the sources panel is what
distinguishes them, because you can see the correct chunk sitting there unused.

---

## Post-MVP: rewording the grounding instruction (D-017) · done

The original *"Do not use outside knowledge. Do not guess."* collapsed three
different things into one instruction, and **"do not guess" reads to a model as
"do not reason"** — which is why it refused questions whose answer was in the
retrieved chunk. The new wording separates them: **connecting** stated facts is
allowed, **adding** absent facts never is, and a **partial** answer should say
what is missing.

**Judged with a fixed battery** (`scratch/prompt-eval.js`, six cases, run before
and after), because Phase 5.5 proved this instruction is the only thing
preventing hallucination — a "fix" that loosens it would be a regression.

**4/6 → 5/6, with all three refusal cases holding.** The one-step inference now
works: *"You can contact the Kessler Seismograph Annex liaison at extension
4417."*

**Two things prompting could not fix:**

- **The wrong-antecedent case is a model limit.** Retrieval and rewriting were
  both perfect; `gpt-4o-mini` still quoted the auditor exception. Identical
  prompt on `gpt-4o`: **6/6**. A second prompt attempt gave no improvement and
  was removed rather than kept as dead tokens.
- **The partial-answer clause loses to the pull to finish a sentence.** Under a
  starved retriever (`MATCH_COUNT=1`) both models still invented a reason for
  the Quiet Hour rather than admit the gap. Fixed by retrieving enough context,
  not by wording.

Model left as `gpt-4o-mini` — `gpt-4o` costs ~16× per input token and the gap
showed on one contrived case out of six.

---

## Post-MVP: paragraph-aware chunking (D-018) · done

Phase 5 showed chunking moves retrieval quality more than any other knob, so
this was the change with the most left in it. `chunkText()` now packs **whole
paragraphs** up to a `CHUNK_SIZE` ceiling rather than cutting at a fixed
offset. Sizes unchanged (1000 / 150); the old sliding window survives as the
fallback for oversized paragraphs and for text with no blank lines.

```
Northwind handbook, before : 3 chunks  1000 / 1000 / 907   cut mid-sentence
                     after : 4 chunks   584 / 804 / 720 / 937   all end on a full stop
```

**Re-measured rather than assumed.** Direct-hit scores rose 0.462→0.530,
0.457→0.577, 0.536→0.588, while the absent question stayed at 0.427 and
off-topic stayed under 0.10 — so the band the threshold sits in got **wider**.
`MIN_SIMILARITY` re-checked and left at 0.25. Prompt battery unchanged at 5/6.

**The reason it works:** a chunk is one embedding. One complete idea embeds
cleanly; the tail of one idea plus the head of another embeds as a blur — and a
fixed offset guarantees the second kind at every boundary. On a test document
where a suite's name and its price fell into different chunks, the chunk
holding the **price** scored 0.384 against "what is the nightly rate for the
Presidential Suite?" while the chunk merely naming the suite scored 0.498. The
chunk with the answer ranked below the chunk without it.

**Two things worth keeping:**

- **It only helps where the source has paragraph breaks.** One unbroken wall of
  text still falls back to fixed-size cuts.
- **My first version had a real bug** — the carried overlap tail was emitted as
  a chunk of its own, so 1001 characters with no breaks gave 3 chunks where the
  old splitter gave 2. Caught only by diffing the new output against the old on
  identical input. A regression check now covers it, on a function pure enough
  that it looked obviously correct.

⚠ **Documents ingested before this change keep their old chunks.** Changing the
chunker does not touch what is already stored — delete and re-add.

---

## Post-MVP: streaming responses (D-019) · done

`POST /api/chat` streams as Server-Sent Events when the client sends
`Accept: text/event-stream`, and returns the original JSON otherwise — so every
curl example in the docs still works. Reverses D-010, which kept streaming out
of the MVP so the route stayed readable while being learned.

```
streamed : sources on screen 1,381ms | first word 2,013ms | done 2,651ms
blocking : nothing at all until 2,353ms
```

**Something useful appears 1.7× sooner**, for identical tokens and identical
cost. The best part is not the typing effect: the `meta` event fires before the
model has written anything, so the sources panel is readable *while* the answer
is being generated.

**Three things that made it harder than it looks:**

- **A network chunk does not respect event boundaries.** Both server and
  browser buffer and process only up to the last blank line. Assuming one
  chunk equals one event works until it doesn't, then fails intermittently.
- **Errors after the headers are sent cannot use a status code.** The response
  is committed to 200, so failures travel down the stream as an `error` event.
  Validation errors still return 400, since they happen first.
- **`req.accepts()` honours wildcards and curl sends `*/*`.** Every curl was
  being handed a stream it could not parse. Caught in testing; now an explicit
  header check.

`answerQuestion()` and `answerQuestionStream()` share `prepareAnswer()` rather
than keeping two copies of the pipeline — a retrieval fix applied to one of two
near-identical functions is a bug nobody finds.

---

## `flow.md` · the implemented flow, diagrammed

`architecture.md` § 3 has the original MVP pipelines, which by this point were
three features out of date. [`flow.md`](./flow.md) documents the flow **as
built**:

1. **System overview** — browser, Express, OpenAI and Postgres, including the
   dotted line showing `chunker.js` being served to the browser.
2. **Ingest sequence** — paste → chunk → embed → store, with the R-7 rollback.
3. **Query sequence** — rewrite → embed → two parallel searches → RRF → gate →
   stream, with the same flow written out in eleven numbered sentences.
4. **A where-it-goes-wrong map** — which stage to suspect for each failure
   mode measured in Phase 5, and the rule of thumb: sources irrelevant means a
   retrieval problem, sources correct means a generation problem.
5. **The route table and the seven knobs.**

Every box names the file and function behind it, so it can be read with the
source open. `architecture.md` § 3 now carries a pointer saying its diagrams
are the original design.

---

## What is left — all optional

2. **Decide whether `gpt-4o` is worth ~16× the input cost** — 6/6 on the
   prompt battery versus 5/6 for `gpt-4o-mini` (D-017). One env var. — the most user-visible gap. One cheap model call turns
   "When did they join?" plus history into a standalone query before embedding.
4. **Re-measure `MIN_SIMILARITY`** on a corpus that is not three chunks of one
   invented document.
5. **Paragraph-aware chunking** — 5.1 showed smaller retrieves better, 5.4
   showed too-small cuts answers in half. Splitting on structure gets the first
   without the second.
6. **Streaming**, purely for the feel of it.

**If this is ever deployed, two notes become blockers:** R-1 (the API key) and
R-2 (RLS is enabled but has no policies; `service_role` bypasses it entirely).

---

# Migration to Next.js + TypeScript (Turborepo)

Planned in [`plan/steps.md`](./plan/steps.md) — 8 phases. The POC is finished;
this is the port, not new features.

## Migration plan written · done

An 8-phase plan with one rule at the top: **port, do not improve.** Every
constant in the pipeline — `CHUNK_SIZE` 1000, `CHUNK_OVERLAP` 150,
`MIN_SIMILARITY` 0.25, `MATCH_COUNT` 5, `RRF_K` 60, `MAX_HISTORY` 6, the
`buildPrompt()` wording — was set by measurement in Phase 5, and changing any of
them *during* the port destroys the only available proof that the port worked: a
before/after run of the same eval battery on the same corpus.

**Why that rule needed to be written down.** A TypeScript port invites tidying,
and the things most inviting to tidy here are exactly the ones that took
measurement to get right. D-017's grounding line reads like it could be
shortened. `req.accepts()` reads like the polite version of the explicit header
check. Both would pass review and both would be wrong.

The five traps identified, each with the mitigation in the phase where it bites:

| Trap | Why it matters | Where |
|---|---|---|
| The `service_role` key can reach the browser | Next.js has no server/client boundary by default. A `NEXT_PUBLIC_` prefix or one import from a Client Component inlines a master key into the bundle. `import 'server-only'` makes it a build error | Phase 3 |
| SSE is not `res.write()` | Route Handlers return a `Response`, so the stream becomes a `ReadableStream`. Four details must survive: the explicit `Accept` check, `X-Accel-Buffering: no`, the abort guard, and the two-delivery contract | Phase 5 |
| The `chunker.js` static-serve hack | Disappears — it becomes an ordinary workspace import, which is a genuine improvement, not a loss | Phase 6 |
| The eval corpus was gitignored | See below. Fixed first | Phase 0 |
| Turbo caches against declared env vars only | An undeclared `SUPABASE_URL` means a cached build can silently point at the wrong project | Phase 1 |

## Phase 0 — baseline · done, except the measurement

### 1. The eval corpus was not in version control

`tools/prompt-eval.js` asserts on six cases, and three of them name facts —
the Bay 3 freezer temperature, extension 4417, the violet badge escort ratio —
that exist in exactly one document: the Northwind Labs handbook. That document
lived only in `scratch/testdoc.json`, and `.gitignore` excludes `scratch/`.

**What that means in practice.** `CLAUDE.md` says *"Re-run `npm run eval` after
any edit to `buildPrompt()`"*, and calls that prompt the only thing separating a
grounded answer from a confident invention. The command enforcing that rule
could not be run from a fresh clone of this repo, and was one `git clean -fdx`
from being unrunnable here.

Copied to `fixtures/northwind.json` and committed. **2,607 characters** —
matching the figure at the top of `notes.md`, which confirms it is the same
document every measured number in that file came from. `fixtures/README.md`
records why it is committed and why only one corpus may be loaded at a time.

### 2. `todo.txt` moved out of `sample-documents/`

It sat in a folder whose own README says *"paste each one into the admin page as
a separate document"*, next to eight files that are meant to be pasted. It is a
list of future product ideas. Moved to `todo.md` at the repo root.

### 3. The measurement — deferred, deliberately

`plan/baseline/eval-before.txt` and `scores-before.txt` do not exist yet.

Capturing them requires the database to hold the Northwind handbook **and
nothing else**, and it currently holds the eight Villa Amihan documents. The two
cannot be loaded at once for this purpose: `03-amenities-and-facilities.md`
documents the resort's parking, so the eval case `absent-2` — *"How many parking
spaces does the building have?"*, which exists to prove that a plausible but
absent fact is still refused — would receive a genuine, correct answer and be
scored a **failure**. The battery would report a regression that is not one.

Clearing the corpus is fully reversible (the eight source files are in
`sample-documents/`), but it is the user's data and the call was to leave it.
Recorded as the one open blocker on migration Phase 4, with the exact commands,
in `plan/baseline/db-state.md`.

### 4. What was observed instead

Read-only, against project `jkpdxolpydnenxeljmln`:

| | |
|---|---|
| `documents` / `chunks` | 8 / 30 — 3.75 chunks per document at 1000/150 |
| `conversations` / `messages` | 150 / 428 |
| Loaded corpus | Villa Amihan, ingested 2026-09-19, ids 27–34 |
| node / npm | v24.19.0 / 11.17.0 |
| express / supabase-js / dotenv | 4.22.3 / 2.116.0 / 16.6.1 |
| Models | `gpt-4o-mini`, `text-embedding-3-small` |

**The one finding worth carrying forward:** selecting `embedding` from `chunks`
returns a **string**, which parses to exactly 1,536 numbers.

This is *not* the trap in `CLAUDE.md` § 5. The column is a real `vector(1536)` —
a text column could not be ordered by `<=>`, and `match_chunks` does exactly
that. What is a string is only PostgREST's JSON serialisation of the vector type
on the way out, and nothing in `rag.js` ever reads a vector back: every
comparison happens inside Postgres.

It matters in migration Phase 3, because `supabase gen types typescript` will
type that column `string`. Changing it to `number[]` to make the types look
right would be a lie the compiler accepts and the runtime does not — which is
precisely the failure mode TypeScript is being adopted to prevent.

### What Phase 0 proves

That the migration is now falsifiable in principle — the corpus exists in git,
the versions are recorded, the database state is written down — and that it is
not yet falsifiable in practice, because the numbers have not been taken. The
distinction is recorded rather than glossed, because "the command succeeded" is
not "the effect happened", and a plan that claims a baseline it does not have is
worse than one that says plainly where the gap is.

## Phase 1 — workspace skeleton · done

The POC now lives at `apps/legacy-poc/` inside a pnpm + Turborepo workspace, and
runs there unchanged.

### What was built

| | |
|---|---|
| `pnpm-workspace.yaml` | `apps/*`, `packages/*` |
| `turbo.json` | seven tasks; `globalEnv` naming all five secrets plus `PORT` |
| `package.json` (root) | workspace scripts only — `dev`, `build`, `lint`, `typecheck`, `test`, `eval`, `scores` |
| `packages/tsconfig` | `@rag/tsconfig` — `base.json` (strict, `moduleResolution: bundler`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`) and `node-library.json` |
| `apps/legacy-poc/` | `server.js`, `src/`, `public/`, `tools/`, both `.sql` files |

Every file moved with `git mv`; git recorded all 15 as 100% renames, so
`git log --follow` on `rag.js` still reaches the commit that wrote it.

### Verified, not assumed

Server started from its new home with `pnpm --filter legacy-poc start`:

| Check | Result |
|---|---|
| `GET /` , `/admin.html`, `/style.css` | 200 |
| `GET /chunker.js` | 200 — the `express.static` hack still works from the new path |
| `GET /api/documents` | the eight Villa Amihan documents, with chunk counts |
| Boot banner | both model names printed, so env loading works from the new cwd |
| `express` / `@supabase/supabase-js` / `dotenv` | 4.22.3 / 2.116.0 / 16.6.1 — **identical to the Phase 0 baseline**, so switching package manager did not move the dependency graph |
| `node --check` on both tools | clean |
| All nine frozen constants, read out of the moved modules | `CHUNK_SIZE` 1000, `CHUNK_OVERLAP` 150, `MATCH_COUNT` 5, `CANDIDATE_COUNT` 10, `RRF_K` 60, `MIN_SIMILARITY` 0.25, `MAX_HISTORY` 6, `REWRITE_MAX_TOKENS` 60, `NO_ANSWER` exact — all match § 0 of `plan/steps.md` |

### The blocker this turned up: the OpenAI key has expired

The end-to-end check — one real question against the loaded corpus — returned:

```
HTTP/1.1 401 Unauthorized
{"error":"OpenAI rejected the API key — check OPENAI_API_KEY in .env (HTTP 401):
 Your API key has expired. Create a new API key to continue."}
```

**This is not caused by the move.** The opposite: it is proof the move worked.
The key was read from `.env` at the new path, sent to OpenAI, and rejected *as
expired* rather than as missing — which means env loading, the route, the
pipeline and `openai.js` all functioned. It also exercised the error map end to
end: an upstream 401 arrived at the client as a 401 carrying the real upstream
sentence, exactly as `architecture.md` § 9 specifies and with no swallowing.

Supabase is unaffected — `/api/documents` returns real rows.

**What it blocks:** everything that calls OpenAI. That includes the Phase 0
baseline, which was already deferred, and Phase 4's verification, which depends
on it. Replacing `OPENAI_API_KEY` in `.env` is now on the critical path for the
migration, not just for using the app.

### Three deviations from the plan, with reasoning

**1. pnpm 12.5.1, not pnpm 9.** `corepack enable pnpm` installs what corepack
ships, which is 12.5.1. No reason to pin backwards; `packageManager` in the root
`package.json` now pins it so every machine gets the same one.

**2. The fixture stays at `fixtures/` in the repo root.** The plan said to move
it next to `legacy-poc`. It is a data file that *no code reads* — the corpus is
loaded by a human running `curl -d @fixtures/northwind.json`, and
`prompt-eval.js` only assumes the result is in the database. Moving it now means
moving it again at Phase 4 and editing the path in three documents twice, for no
gain. It moves once, to `packages/rag/fixtures/`, when there is a package that
actually reads it.

**3. `--env-file=../../.env`, rather than moving or copying `.env`.** The POC
calls `import 'dotenv/config'`, which resolves `.env` relative to the working
directory — and pnpm runs each package's scripts from the package directory, so
the POC would have found nothing. The options were: edit `server.js` (breaks
"moved unchanged"), copy `.env` into the app (two files holding the same secrets,
free to drift), or load it from the launcher. The launcher wins: every source
file is byte-identical to what it was, the secret exists once, and Node's
`--env-file` takes precedence because dotenv does not override variables that are
already set. It is also a preview of Phase 4, where `--env-file` removes the
`dotenv` dependency outright.

### Also updated, so the docs stop lying

`README.md`, `CLAUDE.md` and `BUILD.md` all describe `src/rag.js` and
`schema.sql` at the repo root, and `CLAUDE.md` forbids TypeScript and
frameworks. Rather than rewrite them now — Phase 7's job, when there is one
stack to describe — each carries a banner saying which parts are now historical
and which still bind. The two rules called out as binding *harder* during a port
are the ones a port is most likely to erode: the key never reaches the browser,
and `pnpm eval` is re-run after any change to `buildPrompt()`.

## Phase 2 — `@rag/chunker` and `@rag/openai` · done

The two leaf modules are TypeScript. The chunker is proven byte-identical to the
JavaScript it was ported from; the OpenAI client typechecks and its error
contract is verified against the live API.

### `@rag/chunker` — proven, not reviewed

`tools/parity.mjs` runs the old chunker and the new one over the same inputs and
compares with `JSON.stringify`:

| | |
|---|---|
| Documents | **17** — the 8 `sample-documents/*.md`, the Northwind fixture, and 8 synthetic shapes |
| Configurations | **4** — defaults (1000/150), 300/50 and 4000/150 (the two Phase 5 measured), and 1000/0 |
| Also compared | `estimateChunkCount` on every document, plus `CHUNK_SIZE` and `CHUNK_OVERLAP` themselves |
| Result | **87 comparisons, 0 differences** |

The synthetic shapes exist because no real document in the repo exercises the
branches most likely to break: empty and whitespace-only input, a 3,500-character
wall with no blank lines (the D-018 sliding-window fallback), a heading followed
by an oversized paragraph (the special case that stops `# Refund Policy` being
emitted as its own 15-character chunk), six 300-character paragraphs (where the
overlap gets dropped), CRLF line endings, and multi-byte characters.

**Why this was worth building rather than reading the diff.** A chunk boundary
that moves by one character changes what gets embedded, which changes every
similarity score downstream. That would surface in Phase 4 as a drifted eval
number with no obvious cause, days after the change that caused it. The constants
are compared for the same reason: a chunker that behaves identically but exports
`CHUNK_SIZE = 900` passes every behavioural test and silently re-chunks the next
document differently from the 30 chunks already in the database.

Also added: **13 vitest cases** stating what the chunker is *supposed* to do.
The parity script dies with `apps/legacy-poc` at Phase 7; these outlive it.

### `@rag/chunker` has no dependencies, and now cannot have any

In the POC, "this file has no imports" was a convention held up by a comment and
by `server.js` serving the file straight to the browser. It is now an empty
`dependencies` block in a package manifest. The rule became checkable at exactly
the moment the mechanism enforcing it was removed.

### `@rag/openai` — one real change, and it is the typed error

The JS attached `status` to a plain `Error` after construction. It is now an
`OpenAIError` class with `readonly status: number`. Behaviour is identical —
same message text, same property — but the error map in the web app
(`401 and 429 pass through, >= 500 becomes 502`) is built entirely on that
property, and leaving it untyped would leave the one part of the contract that
matters unchecked.

Everything else is the same code: raw `fetch`, no SDK (D-002), the sort by
`index` rather than trusting response order, the SSE buffering across network
chunk boundaries, and the `sawDone` guard that refuses to present a truncated
stream as a complete answer.

Response bodies are cast at the boundary (`as EmbeddingsResponse`) rather than
validated. That is honest about what is happening — a cast is a claim about
someone else's JSON, and pretending otherwise would need a schema validator this
package has no business depending on.

### The 1536 check is still blocked, but the failure verified something

`embed(['hello'])` against the live API:

```
threw       : OpenAIError
instanceof OpenAIError: true
status      : 401 (typeof number)
message     : OpenAI rejected the API key — check OPENAI_API_KEY in .env
              (HTTP 401): Your API key has been invalidated.
```

Note the upstream sentence **changed** — 2026-09-21 it read *"Your API key has
expired. Create a new API key to continue."*, today *"Your API key has been
invalidated."* Same 401; OpenAI's own wording differs. Recording both, because
the next person to read this will otherwise wonder which one they should expect.

The success path — an embedding of length 1536 — remains unverified and is
carried forward. What the failure *did* prove is the contract the entire route
layer depends on: the thrown value is an `OpenAIError`, `status` is the number
`401` rather than a string, and the message is formatted exactly as the JS
version formatted it.

### One build-system fix worth remembering

`rootDir` and `outDir` in `@rag/tsconfig/node-library.json` resolved relative to
**that file's** directory, not the package extending it:

```
error TS6059: File '.../packages/chunker/src/index.ts' is not under
rootDir '.../packages/tsconfig/src'
```

Relative paths in an extended tsconfig always resolve against the config that
declares them. So the shared config now holds only path-independent options, and
each package declares its own `outDir`/`rootDir`. Same rule applies to `include`.

Two smaller ones: pnpm 12 refuses to run a dependency's install scripts until
explicitly allowed, so `esbuild` (vitest's compiler) is approved in
`pnpm-workspace.yaml` with a note on why. And on Windows, `import()` of an
absolute path reads `C:` as a URL scheme — the parity script uses
`pathToFileURL`.

### Verification summary

| Command | Result |
|---|---|
| `pnpm build` | 2 packages, clean |
| `pnpm typecheck` | 2 packages, clean |
| `pnpm test` | 13 passed |
| `pnpm --filter @rag/chunker parity` | 87 comparisons, 0 differences |
| `embed(['hello'])` → 1536 | **blocked** — invalid API key |

## Phase 3 — `@rag/db` · done

One typed client, the schema moved into the package that owns it, and the
service-role key made structurally unable to reach a browser.

### Tenancy: decided, single tenant

`plan/steps.md` § Phase 3 called this the last cheap moment to add `tenant_id`.
Asked and answered on 2026-09-22: **no**. The port stays a port, which keeps the
Phase 4 eval comparison meaningful. Multi-tenancy becomes its own plan after
Phase 7 — and it now carries a known, accepted cost: a backfill plus a rewrite of
every query and both SQL functions, with the filter pushed *inside*
`match_chunks` so it stays indexable.

### The guard is real, and it has a price that was measured

`src/client.ts` opens with `import 'server-only'`. Verified both directions
rather than assumed:

```
node                             -> This module cannot be imported from a Client
                                    Component module.
node --conditions=react-server   -> imports fine; exports supabase,
                                    parseStoredVector, VECTOR_DIMENSIONS
```

So a Client Component importing `@rag/db` fails **at build time** instead of
inlining a key that bypasses RLS entirely into a bundle served to every visitor.

**The cost, found by testing rather than by reading about it:** a plain Node
process has no `react-server` condition either, so `import 'server-only'` throws
there too. Any script importing this package must run with
`node --conditions=react-server`.

That matters more than it first looks. `CLAUDE.md` names `npm run eval` as the
gate on every `buildPrompt()` change, and from Phase 4 those tools import the
pipeline, which imports this package. **So `pnpm eval` and `pnpm scores` will
need that flag**, or the battery stops running — and a gate that does not run is
not a gate. Recorded here, in `packages/db/README.md`, and in the plan, because
the failure mode is a confusing module error in a tool nobody expected to break.

The alternative — dropping `server-only` and relying on discipline — was
rejected. Discipline is what the POC had, and it worked only because Express
made the boundary physical.

### The types are hand-written, and why that is not laziness

The plan called for `supabase gen types typescript`. It needs either a personal
access token (`supabase login`, interactive) or a database URL, and the direct
host is gone:

```
getaddrinfo ENOTFOUND db.jkpdxolpydnenxeljmln.supabase.co
```

Supabase serves direct connections over IPv6 only now; reaching the database
from a script means the connection pooler, whose hostname carries a region this
repo never recorded.

So `src/database.types.ts` is written from `sql/schema.sql` and
`sql/schema-hybrid.sql` — which are committed, are what actually ran, and are
already the source of truth this project treats as authoritative. The file's
header carries the regeneration command and says to **diff** the result rather
than trust either copy blindly.

Writing them by hand forced two things a generator would have decided silently:

**1. The vector column is typed `string`.** Phase 0 observed that a
`vector(1536)` comes back from PostgREST as a string that parses to 1,536
numbers. The type now says `StoredVector = string` for reads and
`VectorInput = number[] | string` for writes. Typing it `number[]` because that
is what it "should" be would be a lie the compiler accepts and the runtime does
not — exactly the failure mode TypeScript is here to prevent.

**2. `id` on the three identity tables is `id?: never` in Insert.** They are
`generated always as identity`; Postgres rejects a supplied value. A generator
would have written `id?: number` and left a foot-gun typed as legal.

### The verification does not need an OpenAI key

`pnpm --filter @rag/db verify` — **10 checks, all passing**:

| Check | Observed |
|---|---|
| `documents` / `chunks` / `conversations` / `messages` readable | 8 / 30 / 153 / 428 rows |
| Embedding arrives as a string | `typeof string` |
| Parses to finite numbers | 1536 dims |
| `match_chunks` rows match `MatchRow` | shape ok |
| A chunk is its own nearest neighbour | chunk 106, top 106 |
| **Self-similarity is 1** | **1.000000** |
| Ordered most-similar first | 1.000 > 0.757 > 0.655 |

The query vector is an embedding **already in the database**, so the whole run
costs nothing and needs no API key — which is why Phase 3 could proceed while
the OpenAI key is still invalid.

**The sharpest check is the cheapest one.** A chunk searched against its own
embedding must return itself at similarity exactly 1. If the vector had been
stored into a text column by accident — `CLAUDE.md` § 5, the failure that
produces no error at all — that number would not be 1, and nothing else in the
system would have complained. `1.000000` is the proof that the column is a real
vector and that `<=>` is doing vector arithmetic on it.

Note `conversations` is now 153, up from 150 at Phase 0: the three chat attempts
made during Phases 1 and 2 each created a conversation row before the OpenAI
call failed. Harmless, and a small reminder that the conversation row is created
before anything can fail (`rag.js` step 1).

### What is in the package

| Path | |
|---|---|
| `sql/schema.sql`, `sql/schema-hybrid.sql` | moved with `git mv`, unchanged |
| `src/client.ts` | the POC's `supabase.js` verbatim, plus the guard and `createClient<Database>` |
| `src/database.types.ts` | hand-written; 4 tables, 3 functions |
| `src/index.ts` | `MatchRow`, `FtsRow`, `parseStoredVector`, `VECTOR_DIMENSIONS` |
| `tools/verify.mjs` | the 10 checks |
| `README.md` | the guard's cost, and the two schema facts that are expensive to get wrong |

`parseStoredVector()` is the runtime guard the plan asked for. Nothing in the
pipeline reads an embedding back today — every comparison happens inside
Postgres, which is the point of `match_chunks` — so it earns its place by being
what the verification script uses, and by existing before the first piece of
code that needs one has to invent it in a hurry.

## Phase 4 — `@rag/pipeline` · code complete, verification partial

The 645 lines of `rag.js` are TypeScript, split five ways. **This phase is not
closed**: the check that defines it — `pnpm eval` matching the baseline — cannot
run while the API key is invalid.

### The split

| File | From `rag.js` | Holds |
|---|---|---|
| `constants.ts` | 152–203 | the seven knobs, collected rather than scattered |
| `types.ts` | (new) | `Source`, `Answer`, `StreamMeta`, `FoundBy`, `HistoryMessage`, `RetrievedChunk` |
| `ingest.ts` | 28–143 | `ingestDocument`, `listDocuments`, `deleteDocument`, `getChunks` |
| `prompt.ts` | 213–263 | `buildPrompt` |
| `retrieve.ts` | 301–436 | `rewriteQuestion`, `retrieve` |
| `answer.ts` | 461–645 | `prepareAnswer`, `answerQuestion`, `answerQuestionStream`, `saveMessages`, `getMessages` |

`constants.ts` exists because the convention in `CLAUDE.md` — every knob at the
top of its module, in SCREAMING_SNAKE_CASE, so the dials are findable — would
have been destroyed by splitting one file into five. Collecting them preserves
the property that made the convention worth having.

The types in `types.ts` existed before as whatever properties an object literal
happened to carry, described in a JSDoc block and enforced by nothing. They are
the contract between the pipeline and both screens, so they now have names.

### What was proved, without an API key

`pnpm --filter @rag/pipeline parity` — **22 comparisons, 0 differences**,
running the old `rag.js` and the new package against identical inputs:

| Covered | How |
|---|---|
| All seven constants | compared by value, because a drifted constant changes retrieval without changing any logic |
| `buildPrompt` | 4 inputs: no chunks, one chunk, five chunks with history, and content full of newlines, quotes and unicode |
| `retrieve` | 7 queries against the live database |
| `listDocuments`, `getChunks`, `getMessages` | live reads, compared exactly |

**The `retrieve` coverage is the part worth having.** The query vector is an
embedding already stored in a chunk row, so the whole run is free and needs no
OpenAI. The seven queries deliberately produce different shapes, and the two
implementations agreed on every one:

```
"What is the Wi-Fi password?"        vector:10 keyword:3  -> both both vector vector vector
"extension 4417"                     vector:10 keyword:4  -> both both vector keyword vector
"What is the capital of France?"     vector:10 keyword:0  -> vector vector vector vector vector
"pool refill time and early check-in" vector:10 keyword:10 -> both both both both vector
```

That exercises RRF fusion with both lists populated, with one list empty, and
with a chunk rescued by keyword search alone — which is D-015's entire reason
for existing, and the part of the port where a subtle mistake would have been
invisible until a user asked about an identifier.

### What is NOT proved, stated plainly

`ingestDocument`, `rewriteQuestion`, `answerQuestion` and `answerQuestionStream`
call OpenAI. The key is still invalid — a **third** distinct message today:

```
2026-09-21  Your API key has expired. Create a new API key to continue.
2026-09-22  Your API key has been invalidated.
2026-09-22  Incorrect API key provided: sk-proj-****6DwA
```

`pnpm eval` and `pnpm scores` were run anyway, and the result is worth recording
because of *where* they fail:

```
at embed          (packages/openai/dist/index.js)
at prepareAnswer  (packages/rag/dist/answer.js:53)
at answerQuestion (packages/rag/dist/answer.js:94)
at                (packages/rag/tools/prompt-eval.mjs:73)
```

Every module resolved, `server-only` loaded, the pipeline ran, and the first
thing to fail was the OpenAI call. **That proves the wiring and nothing about
the behaviour** — which is exactly the distinction this project keeps insisting
on, and the reason the phase stays open rather than being marked done.

### The tools were ported by changing only their imports

`diff` between the old `prompt-eval.js` and the new `prompt-eval.mjs` is two
hunks: the header comment and the import block. The six cases, the multi-turn
loop and the scoring are byte-identical. That is deliberate — the battery is the
gate on `buildPrompt`, and a gate that was rewritten at the same time as the
thing it guards is not a gate.

They are `.mjs`, not `.ts`. The plan said `.ts`; they are scripts rather than
library code, `packages/db` and `packages/chunker` already carry `.mjs` tools,
and making them TypeScript would have meant contorting `rootDir` to emit
`dist/tools/` alongside `dist/index.js` for no benefit.

**Both carry `--conditions=react-server`**, the cost recorded in Phase 3.
Without it `@rag/db` refuses to load and the battery cannot run at all.

### One fidelity slip, caught by reading an error dump

The first run printed `partial: undefined` on every `OpenAIError`. Under
`target: ES2022` TypeScript compiles a declared class field into a
`defineProperty` in the constructor, so `readonly partial?: string` gave every
error an own property set to `undefined` — where the JS original left it absent
entirely.

Harmless to the code that reads it (`typeof x === 'string'` is false either
way), but it is a difference from the original, and it would appear in every
logged stack trace. Changed to `declare readonly partial?: string`, which emits
nothing. Verified:

```
own properties: status, name
has partial   : false
```

Small, but it is the kind of thing that makes "identical behaviour" either true
or nearly true, and nearly true is what this whole phase is trying to avoid.

## Phase 5 — API routes · done

The six endpoints are Next.js Route Handlers, and the proof is not a reading of
the diff: the Express POC ran on **:3099** and the Next app on **:3000** at the
same time, and every response was compared.

### 24 comparisons, 0 differences

`pnpm --filter web parity` hits both servers with identical requests:

| Group | Cases |
|---|---|
| Reads | `GET /api/documents`, `GET /api/documents/34/chunks` — full body equality, not shape |
| Document validation | missing body, missing title, blank title, missing content, blank content, over-length content, non-string title |
| Id handling | `abc`, `0`, `-5`, a valid-but-absent id, on both DELETE and chunks |
| Chat validation | missing message, blank message, over-length message, non-string conversationId |
| The error map | a valid question → upstream 401 reaching the client as a 401 |
| Content negotiation | `Accept: */*` and `application/json` both get JSON |
| Streaming | `Accept: text/event-stream` → 200, `X-Accel-Buffering: no`, failure as an `error` event |

Body equality matters as much as status equality, because the screens render
the `error` string verbatim. `"Document is 100001 characters; the limit is
100000"` still tells a user exactly how much to cut.

### The dead API key turned out to be a test fixture

Two of the hardest parts of this phase are normally awkward to test, and an
invalid key exercises both for free:

- **An upstream 401 must reach the client as a 401**, not as a 500, carrying
  OpenAI's own sentence. That is the error map working end to end.
- **A failure after the headers have gone out cannot use a status code.** The
  SSE response is already a 200, so the failure has to travel down the stream
  as data. Both servers produced exactly that:

```
legacy   200 text/event-stream  events=[error]
next     200 text/event-stream  events=[error]
   OpenAI rejected the API key — check OPENAI_API_KEY in .env (HTTP 401): ...
```

Identical wording, identical delivery. A client that ignores `error` events
would show a half-answer as a whole one — which is why the client must treat
one as seriously as a bad status.

### The regression I introduced, and how it surfaced

The env check started as a throw at module scope, mirroring the POC's
`process.exit(1)` as closely as Next allows. Testing it with an empty
`OPENAI_API_KEY` showed the problem:

```
HTTP 500
<!DOCTYPE html>…<h1>500</h1><h2>Internal Server Error.</h2>…
```

**A module that throws while loading never finishes loading**, so the handler
it exports never exists, so `withRoute` never runs. The real message reached
the server log and nothing else — precisely the generic "something went wrong"
that `architecture.md` § 9 forbids.

Fixed by splitting the two jobs the POC's single check was doing: the missing
variables are logged **at import** (one line, immediately, as § 8 wants) and
`assertEnv()` throws **per request** inside `withRoute`, so the message reaches
the client (as § 9 wants). Now:

```
HTTP 500
{"error":"Missing required environment variable(s): OPENAI_API_KEY. Copy .env.example to .env and fill it in."}
```

Worth recording because it is a failure mode the POC could not have: Express
had one boot moment, and Next has none.

### Decisions this phase forced

**`withRoute` must wrap every handler, by hand.** Express called its error
middleware for anything that threw; Route Handlers have no equivalent. One
unwrapped handler and that route answers with Next's generic 500 instead of the
real reason. There is no way to enforce this in the type system — it is a
review item, and it is in `apps/web/README.md`.

**`lib/limits.ts` is separate from `lib/env.ts`.** The admin page renders a live
character count against `MAX_CONTENT_LENGTH`, so a Client Component has to
import it — and importing anything from a `server-only` module fails the build,
correctly. This is the line the monorepo makes explicit: values the browser may
know, apart from values it may not. It also removes the POC's
`// must match server.js` duplication, the second of the two warts this
migration deletes.

**zod at the boundary (D-022).** The hand-written `typeof` ladder was right for
a three-dependency learning build. With two clients, a streaming route and types
to keep honest, a schema that produces the parsed *type* as well as the check is
worth one dependency. The error strings are copied character for character,
because they are part of the contract.

**The root `.env` is loaded by `next.config.mjs`.** Next reads `.env` from the
Next project root, which is `apps/web`; the secrets live at the repo root where
the POC, the eval tools and the db verification all read them. Copying them
would mean two files holding the same key, free to drift, and two places to
revoke when one leaks.

### Still unverified

Everything that needs a working key: a real ingest, a real grounded answer, a
real stream of deltas. The routes are proven to carry a failure correctly; they
are not yet proven to carry an answer.

## Phase 6 — the two screens · built, not signed off

`screens.md` S-1 and S-2 are React. They compile, render and serve. **Nobody has
clicked them yet**, so this phase is marked built rather than done.

### What was ported

| From | To | Lines |
|---|---|---|
| `public/index.html` + `app.js` | `app/page.tsx` | 439 → ~330 |
| `public/admin.html` + `admin.js` | `app/admin/page.tsx` | 319 → ~300 |
| the sources panel, inline in `app.js` | `components/sources-panel.tsx` | — |
| `readEventStream` + `describeFailure` | `lib/chat-stream.ts` | logic unchanged |
| `public/style.css` | `app/globals.css` | 275, verbatim |

The SSE reader moved almost word for word, including the comment explaining why
`EventSource` cannot be used: it only issues GET requests, and the question has
to go up in a POST body. That constraint has not changed, so neither has the
hand-written parser or its buffering across network chunk boundaries.

### Two rules, one of which is now free

`CLAUDE.md` demands `textContent`, never `innerHTML`, for anything from the
server or the model. React escapes children by default, so the rule costs
nothing here — and it comes back the instant anyone reaches for
`dangerouslySetInnerHTML`, which is exactly what adding markdown rendering would
require. The comment at the top of `app/page.tsx` says so, because the rule
being free is not the same as the rule being gone.

The second rule — no markdown in the MVP, newlines handled by CSS
`white-space: pre-wrap` — is unchanged and needed no work.

### The state model, and the one thing it had to get right

The POC built DOM nodes imperatively and held a reference to the current bubble.
React needs the turns as data, so a turn is now one of four shapes: `user`,
`pending`, `answer` (with optional `error`), `failed` (with Retry).

The distinction that had to survive is the one the POC drew with
`if (bubble && bubble.textContent !== '')`: **a failure arriving after the
answer has started keeps the partial text and puts the error underneath it**,
while a failure before it replaces the whole turn with a Retry button. Throwing
away text the model already produced, because something broke afterwards, is a
worse outcome than showing it with a warning.

Retry still removes the question as well as the error, for the reason the POC
recorded: `send()` re-adds the user's message, so leaving the original would
show the same question twice after one retry.

### Scrolling: `useLayoutEffect`, not `useEffect`

The POC scrolled synchronously inside its DOM writes. In React, scrolling in a
`useEffect` runs after the browser has painted, which produces a visible jump on
every delta. `useLayoutEffect` runs before paint.

The "only follow the text if the reader is already at the bottom" rule survives
as a ref updated by `onScroll` — yanking the viewport while someone is re-reading
an earlier answer is worse than making them scroll.

### The `chunker.js` hack is gone, and the proof is in the HTML

`server.js:62` served `src/chunker.js` to the browser so the admin page's live
estimate used the server's `CHUNK_SIZE`. The admin page now does
`import { CHUNK_SIZE, CHUNK_OVERLAP, estimateChunkCount } from '@rag/chunker'`,
and the rendered page says:

```
0 characters · ≈ 0 chunks (1000 chars, 150 overlap)
```

Those two numbers came from the package the server chunks with. One definition,
no static-file route, no chance of drift. The discipline that made it possible —
pure, no I/O, no dependencies — is kept anyway, because that is what makes the
file readable on its own.

`lib/limits.ts` does the same job for `MAX_CONTENT_LENGTH`, which is why it had
to be split out of the `server-only` `lib/env.ts` back in Phase 5.

### The service-role grep finally means something

Client components did not exist until this phase, so `plan/steps.md` § 2.1's
check had nothing to catch. Run against the built client bundle now:

| Pattern | Files in `.next/static/` |
|---|---|
| `service_role` | 0 |
| `SUPABASE_SERVICE` | 0 |
| the live service-role key's first 24 chars | 0 |
| the live OpenAI key's first 24 chars | 0 |
| `sk-proj` | 0 |
| `eyJhbGci` | 0 |

`SUPABASE_SERVICE_ROLE_KEY` appears in exactly one place: a **server** chunk.
That is the evidence; "I was careful" is not.

### What has not been verified, precisely

Browser tooling was declined this session, so everything below was reasoned
about and compiled but not clicked:

- text appearing token by token, and the sources panel being on screen *before*
  the first token (the whole point of D-019);
- click-to-expand on a source chunk, and on a document row;
- Retry after a failure;
- the delete confirmation and the list refreshing after it;
- the textarea growing with its content, and Enter vs Shift+Enter;
- the empty-knowledge-base hint, which needs a database with no documents.

**A five-minute check, once there is a working API key:**

```sh
pnpm --filter web dev      # http://localhost:3000
```

1. `/admin` lists 8 documents with chunk counts; click a title, chunks appear.
2. Paste a document with a fact the model cannot know; the estimate updates as
   you type; add it.
3. Ask about that fact on `/`. The answer should stream, with the sources panel
   visible before the text finishes.
4. Delete the document and ask again — it must say it does not know.

Steps 2–4 are the `mvp.md` definition of done, and they need the key regardless
of the UI.

## Phase 7 — cutover · done

`apps/legacy-poc` is gone. The repo is one Next.js app and five packages.

### The decision that shaped this phase

Phase 4 was never closed, because its proof — `pnpm eval` matching the Phase 0
baseline — needed a baseline that was never captured. Deleting the old
implementation makes any old-versus-new comparison impossible forever, so the
choice was put explicitly: capture it now, or close Phase 4 on the structural
evidence already gathered.

**Decided 2026-09-22: close it on the structural evidence.** Recorded plainly
because it is a real limitation, not a formality:

| Proved | Not proved |
|---|---|
| Chunker output byte-identical, 87 comparisons | That the six eval verdicts are still what they were |
| Pipeline identical on constants, `buildPrompt`, `retrieve`, and three DB reads, 22 comparisons | That a *generated answer* matches what the old code would have produced |
| API identical on 24 request/response pairs, diffed against both servers running at once | — |

The gap is narrower than it sounds: retrieval and prompt assembly are proved
identical, and those are what determine what the model is asked. What is not
proved is the model's half, which is nondeterministic anyway and which the
battery judges by verdict rather than by text.

Before deleting anything, the two parity runs that cost nothing were captured to
**`plan/baseline/parity-final.txt`** — they cannot be re-run now, and a claim
with no artifact behind it is worth very little.

### What was deleted, and what went with it

- `apps/legacy-poc/` — the whole POC.
- `packages/chunker/tools/parity.mjs`, `packages/rag/tools/parity.mjs`,
  `apps/web/tools/api-parity.mjs` — all three imported the old implementation,
  so they became unrunnable the moment it went. They were migration scaffolding
  and always had this expiry date; their results are in `plan/baseline/`.
- The `parity` scripts and the turbo task that ran them.
- `BUILD.md` — byte-identical to `CLAUDE.md`, a duplicate since the repo was
  created.

**What did not go:** the 13 vitest cases in `@rag/chunker`. They state what the
chunker should do rather than what it used to do, so they outlive the thing it
was compared against — which is exactly why they were written in Phase 2.

### Verified after the cutover

| Check | Result |
|---|---|
| `pnpm build` | 5 tasks, clean |
| `pnpm typecheck` | 9 tasks, clean |
| `pnpm test` | 13 passed |
| `pnpm --filter @rag/db verify` | 10/10 |
| Secrets in `apps/web/.next/static/` | **0 files** for all six patterns |

The security grep is the one from `plan/steps.md` § 2.1, and it is the evidence
that item asked for: `service_role`, `SUPABASE_SERVICE`, `sk-proj`, `eyJhbGci`
and both live key prefixes all return zero files.

### The docs, which were the largest part of this phase

`CLAUDE.md` said, in order: no TypeScript, no framework creep, three
dependencies, and here is the layout with `server.js` at the root. Every one of
those was false. A brief that lies to the next person — or the next agent — is
worse than no brief, so it was rewritten around what is now true, and `BUILD.md`
collapsed into it.

**Four decisions amended, four added:**

| | |
|---|---|
| D-009 Express 4 | **Superseded.** Noted that the one place the 4-vs-5 choice actually mattered (async errors not caught, hence the `route()` wrapper) has an exact counterpart in `withRoute()` |
| D-013 Local only | Still true; Phase 8 changes it |
| D-014 No TypeScript | **Reversed** — with the original reasoning left intact, because it was right and has been served. The sentence that changed is "this is a throwaway learning POC" |
| D-020 | Turborepo monorepo: why packages rather than folders, and the honest cost |
| D-021 | Next.js App Router: the three things it makes easy to get wrong |
| D-022 | zod at the boundary; what it still does *not* validate |
| D-023 | Why the env check logs at import and throws per request |

**D-020 records something worth not overselling:** the TypeScript port caught
nothing that was already broken. The two real bugs found during the migration —
`partial: undefined` on every error, and an env check that made the real message
unreachable — were both found by *running* things, not by the compiler. What
made the port safe was the parity tooling.

`architecture.md`, `flow.md`, `mvp.md` and `screens.md` each carry a banner
saying precisely which parts are still binding and which are historical, rather
than being rewritten. Their content is still accurate — the data model, the
pipelines, the prompt, the error policy and every UI state are unchanged. Only
the file names moved, and pretending otherwise by rewriting them would destroy
the record of what was planned and why.

`README.md` was updated properly rather than bannered, because it is the file
someone runs commands from: paths, the pnpm commands, `/admin` instead of
`/admin.html`, and the pipeline diagram, which had never been updated for query
rewriting or hybrid search.

## Phase 6 — signed off

Checked by hand in the browser, 2026-09-22. All four steps of the `mvp.md`
definition of done pass on the new stack:

1. `/admin` lists the documents with chunk counts; a title expands to its chunks.
2. The live estimate updates while typing, and a pasted document embeds.
3. A question about a fact the model cannot know is answered, streamed, with the
   sources panel on screen before the text.
4. Deleting the document makes the same question return the refusal.

**What that closes.** Phase 6 was the last piece carrying an unverified claim,
and it was the one that mattered most: everything else in the migration was
proved by comparison against the old implementation, but the screens had no
counterpart to diff against once they became React. The only way to know was to
use them.

**The migration is functionally complete.** Phases 0–7 are done; Phase 8
(deploy) remains and is optional — D-013's local-only decision still stands
until someone decides otherwise, and `risks.md` R-2 becomes a blocker rather
than a note on the day that changes.

### The honest summary of what this migration proved, and did not

| | |
|---|---|
| **Proved by measurement** | Chunking byte-identical (87 comparisons). Retrieval, prompt assembly, constants and DB reads identical (22). The six API endpoints identical in status and body (24, both servers running at once). No secret in the client bundle (0 files, six patterns). |
| **Proved by use** | The pipeline end to end, on the new stack: real grounded answers over both the JSON and SSE paths, and both screens by hand. |
| **Never proved** | That the eval battery's six verdicts survived the port. The baseline was never captured, and after Phase 7 it cannot be — a deliberate, recorded choice. |

The last row is the one to remember. It is also cheap to fix whenever it
matters: load `fixtures/northwind.json` as the only corpus and run `pnpm eval`.
That will not be a before/after any more, but it will answer whether the battery
passes today, which is the question that actually governs future prompt edits.

---

# Post-migration

## Greeting handling (D-024) · done

"hi" used to return *"I don't know based on the documents I have."* It now gets
a greeting, and nothing else changed.

### Where it went, and where it deliberately did not

**Not in the knowledge base.** That is the obvious fix — paste a greetings
document — and it quietly taxes every other question. That document would
compete for the `MATCH_COUNT` slots on every search, so a chunk of small talk
filling one of five slots is a chunk of the real answer that never reached the
prompt. Retrieval is the wrong instrument anyway: a greeting has no facts to
look up, so the search returns whatever is merely nearest in a corpus with
nothing to say about it — the exact case `MIN_SIMILARITY` exists to reject.

`packages/rag/src/greeting.ts` is pure: no I/O, no model call, no imports. Same
discipline as the chunker, for the same reason — it can be read and tested on
its own. It runs **before** the rewrite, the embedding and the search, so a
greeting costs nothing but the conversation row and returns instantly.

### The failure mode that shaped it

Two things can go wrong here and they are not equally bad:

| | |
|---|---|
| A greeting is missed | The user gets the refusal. Mildly rude. |
| **A question is taken for a greeting** | The user asked something real and got a canned hello, with no sources and nothing explaining why |

Almost all the design guards against the second. The pattern is anchored at both
ends, anything containing `?` is rejected before normalisation strips the
punctuation that reveals it, and anything longer than 24 normalised characters
is rejected as a second line of defence. Most of the 40 unit cases are things it
must **not** claim.

### Verified

| | |
|---|---|
| Unit | **40 cases**, the majority of them negative: `high chair availability`, `hello kitty themed party`, `hi i need the wifi password` |
| Live | **6/6** — greetings greeted, real questions answered, absent and off-topic facts still refused |

The live case that mattered: **`hi, what is the Wi-Fi password?`** is answered
with its three sources intact, not swallowed by the matcher. A greeting that
opens a real question is still a real question.

Both refusal cases still refuse, which is the thing worth checking whenever the
answer path changes — `buildPrompt()` was not touched, so `CLAUDE.md` rule 1 did
not strictly apply, but the refusal is the behaviour most easily broken by
accident and it costs three API calls to confirm.

### What it does not do

Only English, and only greetings. `thanks` and `bye` hit the same wall and are
not handled; adding them is a line in the same file. Greetings in another
language are one line too — the regex is the whole surface.

## Tenancy plan written · done

[`plan.md`](./plan.md) — 8 phases, the plan `plan/steps.md` § 7 deferred and its
Phase 3 callout warned would be expensive if decided late. It *was* decided
late, and the plan is explicit about what that costs: a backfill, and a rewrite
of every query in `@rag/pipeline` plus both SQL functions, rather than one
migration taken at the right moment.

### What was decided before writing, and why those three

Three questions change the shape of the work rather than its details, so they
were answered first:

| Decision | Why this one, not the alternative |
|---|---|
| A tenant is a path segment `/t/<slug>` (**D-026**) | Identical on localhost and hosted. A subdomain needs wildcard DNS and a wildcard cert before the first tenant works at all, and local dev needs a hosts-file trick. Resolution is one function, so subdomains later are one file |
| Per-tenant admin key, scrypt, path-scoped signed cookie, hand-rolled (**D-028**) | ~80 readable lines of `node:crypto` against an auth framework's worth of concepts. D-001/D-002 — "no library does a step" — is still a functional requirement of this repo |
| Persona **is** in scope (**D-029**) | It is what "tenant base" means in `todo.md`: business name and assistant name. It also means `buildPrompt()` changes, which is what makes the missing eval baseline a blocker rather than a note |

### The two rules at the top, and why there are two

`plan/steps.md` needed one rule (*port, do not improve*). This plan needs that
one **plus** a second, because tenancy introduces a failure mode the migration
did not have:

> **Isolation is proven by a test, not by reading the code.**

`service_role` bypasses RLS. After this plan the only thing between tenant A and
tenant B is a `where tenant_id = …` in application code and inside two SQL
functions. A missing filter throws nothing, logs nothing, and returns plausible
answers — the R-3 pattern, aimed at other people's documents. So the acceptance
test is two tenants loaded and each one refusing the other's question
(`leak-1`, `leak-2`, `leak-3`), not a careful reading of thirteen queries.

### The finding that changed the plan

`ensureConversation()` (`packages/rag/src/answer.ts:18`) trusts a
client-supplied `conversationId` without verifying it exists or belongs to
anyone, and `getMessages()` (`:259`) has no tenant filter at all. In a
single-tenant app both are harmless. With tenants they are two distinct holes:

- **History injection** — post tenant A's conversation uuid to tenant B's chat
  endpoint and A's last six messages are loaded as history and pasted into B's
  prompt. The retrieved chunks are correctly B's, which is what makes it hard to
  notice.
- **Transcript read** — any uuid returns its own full transcript, unauthenticated.

This is why Phase 3 is not simply "add `.eq('tenant_id', …)` everywhere", and
why `leak-3` asserts on `getMessages` rather than on an answer.

### The trap that is genuinely new: HNSW post-filtering

An HNSW index does not know what a tenant is. Postgres walks the graph in
distance order, pulls candidates, and *then* discards the ones failing the
tenant filter — giving up after `hnsw.ef_search` candidates (default **40**).

At two tenants this is free. At fifty, a question from a small tenant can walk
40 neighbours that all belong to other tenants and come back with **zero rows**;
the D-008 short circuit fires, and the bot refuses a question it could have
answered. The only sign is `[retrieve] vector:0` in a log nobody is reading.

That is why Phase 2 exists as a phase of its own, before any application code:
`explain analyze` must still report `Index Scan using chunks_embedding_idx`, and
the five chunk ids returned must match the five Phase 0 recorded. Options, in
order: `hnsw.iterative_scan = 'relaxed_order'` set on the function (needs
pgvector ≥ 0.8.0 — check `pg_extension` first), a raised `ef_search`, or a
partial index per tenant, which is correct and unmanageable. Logged as R-10.

### The guard that does not depend on remembering

`chunks` carries `tenant_id` denormalised, because both SQL functions scan
`chunks` alone and joining to `documents` to discover each candidate's tenant
defeats the index before the filter can help. Denormalisation invites drift — a
document under tenant A with chunks under tenant B — so it is enforced by
Postgres rather than by discipline: `unique (id, tenant_id)` on `documents`,
then a **composite foreign key** from `chunks (document_id, tenant_id)`. A
mismatched insert now fails. Same treatment for `messages` → `conversations`.

Every other isolation guarantee in the plan is a filter someone has to remember
to write. This one is four lines that make the mistake impossible, and Phase 1's
verify script asserts it by attempting the bad insert and requiring it to fail.

### One liability turned into the strongest test in the battery

`CLAUDE.md` rule 1 currently says: load `fixtures/northwind.json` **and nothing
else**, because the Villa corpus describes parking and the `absent-2` case
exists to have parking refused. That makes the one test protecting the prompt
unrunnable against a database with real content in it.

Under tenancy the two corpora become two tenants, and `absent-2` stops asserting
"the fact is absent" and starts asserting **"the fact is in this database and
still unreachable from this tenant."** The precondition becomes the feature.
Rule 1 gets amended in Phase 8.

### Also worth writing down

- **`tenant` is a required parameter, never ambient** (D-027). No
  `AsyncLocalStorage`, no module-level current tenant, no `tenantId = 1`
  default. Required means every forgotten call site is a compile error — the
  same move `server-only` made for the service-role key, applied to the tenant.
- **Branding sets CSS custom properties through React's `style` prop** (D-030),
  from a five-key allowlist validated with zod. The obvious implementation is
  `<style dangerouslySetInnerHTML=…>`, which is CSS injection from a database
  column and is precisely what `CLAUDE.md` § Conventions forbids. The `style`
  prop needs no exception to the rule.
- **`admin_key_hash is null` means nobody can administer that tenant**, not
  everybody. Default-deny, because the other default is one forgotten column
  away from an open admin panel.
- **Phase 0 finally pays the baseline debt.** Migration Phase 4 closed on
  structural parity (22/0) and recorded that the eval baseline was never
  captured. A prompt change with no baseline is unmeasurable, so it is the first
  step and the plan says to stop if the battery does not read 5/6.

### Status

**Nothing is implemented.** This entry records a plan, and the next observable
value in this file should be the Phase 0 baseline — real verdicts, real scores,
real chunk ids.

---

## Tenancy Phase 0 — the baseline, captured · done 2026-09-23

**What was done:** Cleared the database down to `fixtures/northwind.json`
alone, which meant deleting the 8 Villa Amihan documents. Then ran the eval
battery and the score probe into `plan/baseline/`, and recorded the raw
`match_chunks` ids plus the pgvector version.

**Why it mattered:** tenancy changes `buildPrompt()`, and until now there was
nothing to compare a prompt change against. Every later phase is now measured
against these files.

**What each observed value proves:**
- **`5/6 as intended`, with only `antecedent` failing.** This is exactly the
  D-017 result, so nothing drifted through the TypeScript/Next.js migration.
  Migration Phase 4 closed on structural parity. This run is the behavioural
  parity that phase never measured.
- **`[retrieve] vector:0 keyword:0 -> fused:0` for "capital of France".** The
  D-008 short circuit still fires before any OpenAI call; the log shows no
  `[openai] chat` line for that case.
- **Chunk ids 139/138/140/137 (freezer) and 140/137/138[/139] (extension
  4417).** Phase 2 re-runs these after the tenant filter goes in. Same ids in
  the same order means the filter did not change what HNSW returns.
- **pgvector 0.8.2.** `hnsw.iterative_scan` exists, so § 2.1's first-choice fix
  for post-filter recall loss is available without an upgrade.

**Traps it hit and avoided:**
- **A dead API key mid-ingest (401).** The `catch` in `ingestDocument()`
  deleted document 36. Without it, a zero-chunk document would have sat in the
  "Northwind only" database. That is R-7 working exactly as designed.
- **Only four ids, not five.** `match_count: 5` against a 4-chunk corpus
  returns four. This is recorded as it is rather than padded.

---

## Tenancy Phase 1 — schema and migration · done 2026-09-23

**What was done:** `packages/db/sql/schema-tenancy.sql` adds:
- a `tenants` table, seeded with `northwind` (id 1, "Northwind Labs", assistant
  "Nora", no admin key);
- `tenant_id` on all four tables, backfilled and then NOT NULL;
- the `(id, tenant_id)` unique keys and the two composite foreign keys;
- three tenant indexes;
- tenant-scoped overloads of `match_chunks` and `match_chunks_fts`.

`schema.sql` was left untouched, as the plan requires. `verify.mjs` gained
checks 11–14. They create and then delete a throwaway `verify-probe` tenant.

**Why it mattered:** this is the data model every later phase stands on. The
composite FK is the one isolation guarantee that does not depend on a filter
being remembered.

**What each observed value proves:**
- **NULL counts 0 · 0 · 0 · 0.** The backfill reached every row, including the
  191 conversations and 494 messages. A missed row would have been invisible to
  `where tenant_id = …`, not an error.
- **`23503 ... violates foreign key constraint "chunks_document_tenant_fk"`.**
  Postgres itself refuses a chunk that claims a different tenant from its
  document. The check passes *because* the insert failed.
- **`match_chunks(own tenant)`: chunk 137 at 1.000000.** The filtered function
  is still a real vector search. It is the old self-similarity check (chunk
  137, 1.000000) run through the new signature.
- **`match_chunks(another tenant)`: 0 rows.** Leakage is caught in SQL, with no
  API key.
- **Eval 5/6, the same verdicts as Phase 0.** The bridge works: chat, rewrite,
  retrieval and message inserts all still function on the un-threaded pipeline.

**The deviation, and why (D-031):** following the plan literally would have
broken ingest, chat and `pnpm eval` until Phase 3, despite the plan saying
Phases 0–2 touch no app code. So the bridge was added: a default of northwind,
plus the old unfiltered functions kept as overloads. It is safe with one
tenant, and it becomes a leak with two, which Phase 2 creates. That is why the
Phase 2 villa ingest must set `tenant_id` explicitly, and why Phase 3 is not
done until the bridge-removal block has run.

**Trap avoided:** `create or replace function` with a new parameter list does
not replace anything. Postgres creates a second overload, and the old signature
stays. It was used deliberately here, and it is also why the removal block has
to name the old signatures explicitly.

---

## Tenancy Phase 2 — the index, measured · done 2026-09-23

**What was done:** Loaded a second tenant, `villa` (id 3, 30 chunks), next to
`northwind` (id 1, 4 chunks). Measured the tenant-scoped searches with
`explain analyze` through a temporary `tenancy_explain()` RPC. Then added
`set hnsw.iterative_scan = 'strict_order'` to `match_chunks`. The full write-up
is in `notes.md` § "Tenancy Phase 2", and the raw plans are in
`plan/baseline/explain-phase2.txt`.

**Why it mattered:** the tenant filter is a post-filter on a global HNSW graph.
That shape can lose recall with no error (§ 2.1, R-10), and this phase is the
only place that is looked at before real tenants depend on it.

**What each observed value proves:**
- **`Index Scan using chunks_tenant_idx` plus a `Sort`.** At this size a
  tenant-scoped search is exact, not approximate, so the § 2.1 failure cannot
  happen today. It is also not the HNSW scan the plan expected. That is
  recorded as a deviation, not hidden.
- **Ids 139 · 138 · 140 · 137 and 140 · 137 · 138, the same as Phase 0.** The
  filter changed nothing about what northwind retrieves, even with 30 villa
  chunks in the same table.
- **Run N: 0 rows. Run O: 5 rows.** With HNSW forced and a short walk, a tenant
  can get nothing back, and iterative scan fixes it. This is the
  before-and-after the plan demanded.
- **`pg_proc` lookup, 0 rows then 1 row.** The setting really is on the
  function, not just in the file.
- **Anon → `42501 permission denied for function tenancy_explain`.** The helper
  that runs arbitrary SELECTs is not reachable with the publishable key.

**Traps avoided:**
- **Seeding villa through `ingestDocument()`** would have filed all 30 chunks
  under northwind, because of the D-031 default. The seed wrote `tenant_id`
  explicitly instead.
- **`relaxed_order`** fixed recall just as well, but can return rows out of
  distance order, which quietly breaks most-similar-first. `strict_order` was
  chosen for that reason.
- **Measuring the function call itself** showed only `Function Scan on
  match_chunks`, because the function is not inlined. The query body was
  explained directly instead, and the setting was proven from the catalog.

---

## Tenancy Phase 3 — the tenant threaded through `@rag/pipeline` · done 2026-09-23

**What was done:**
- `TenantContext { id, slug, businessName, assistantName }` is the pipeline's
  view of a tenant. `loadTenant(slug)` is the only place a `tenants` row
  becomes one, and it names its four columns.
- Every pipeline function that touches the database takes `tenant` as a
  required first argument. Every query gets `.eq('tenant_id', …)`, every insert
  gets `tenant_id`, and both RPCs get `p_tenant_id`.
- § 2.2 is fixed. A client-supplied `conversationId` is used only if this
  tenant owns it. `getMessages()` returns `null` for "not yours / not there"
  and `[]` for "yours, empty".
- The existing routes are pinned to northwind by `bridgeTenant()`.
- The D-031 database bridge is removed, and `schema-tenancy.sql` now describes
  the final state.

**Why it mattered:** this is where Rule 2 becomes code. After this, the only
thing between two tenants is these filters, and the missing default makes a
forgotten one a compile error or a database error, not a silent read.

**What each observed value proves:**
- **15/15 grep lines carry a tenant.** Every call was read line by line, as the
  plan demands. Two lines had no visible filter: the chunk insert, where the
  tenant is in `rows`, and the R-7 cleanup delete, which now filters too.
- **Isolation 11/11, with and without the bridge.** One tenant asking for the
  other's documents, chunks, conversation or transcript gets nothing. A delete
  across tenants is refused. An ingest lands in the right tenant.
- **Score probe byte-identical to Phase 0, and eval 5/6 with the same
  verdicts.** Tenancy is a filter, not a behaviour change. `absent-2` stays
  refused with villa's parking documents in the same table. That means CLAUDE.md
  rule 1's "Northwind only" precondition is now enforced by tenancy rather than
  by discipline. It is amended in Phase 8.
- **`PGRST202` for the old functions, `23502` for a tenant-less insert.** The
  bridge is gone, not merely unused. An un-threaded call now fails loudly.
- **HTTP: a northwind-only list, `[]` and `404` for villa's document 38.** The
  route pin holds end to end, through Next.js.

**Traps hit and avoided:**
- **Phase 1 had silently broken `listDocuments()`.** The composite foreign key
  is a second relationship between chunks and documents, and PostgREST refuses
  to guess between two. Nothing that was being run called it. Naming the
  relationship fixes it, and the name chosen, the composite FK, can only join
  within one tenant.
- **Keeping the bridge in the SQL file** would have re-armed it on the next
  idempotent re-run. The file was rewritten to drop it instead.
- **`parity.mjs` could not be re-run**, because the legacy POC it compared
  against is deleted. That was replaced by measurements that can still be
  taken, and recorded as a deviation rather than claimed.

---

## Tenancy Phase 4 — persona, then measure · done 2026-09-23

**What was done:** `buildPrompt()` takes the tenant and opens with *"You are
{assistantName}, the assistant for {businessName}."* Everything below that line
is D-017's block, byte for byte. The greeting names the tenant's assistant and
business, and it is still pure and still says what the bot is for. The eval
battery now names a tenant for every case and has four new cases, all of which
need both tenants loaded.

**Why it mattered:** a persona is an invitation to be helpful, and being
helpful is how refusals erode (§ 2.6, R-12). Phase 0's baseline existed so this
could be measured rather than assumed.

**What each observed value proves:**
- **Six verdicts identical to Phase 0, on two runs.** The persona line cost no
  refusal and fixed no failure. `antecedent` still gives the auditor 1:1 ratio:
  the same model limit, and the same wrong words.
- **leak-1 refused.** The fact exists in this database (villa's parking), and
  northwind cannot reach it. `absent-2` has been promoted from "absent" to
  "isolated".
- **leak-2: northwind `keyword:0`, villa `keyword:1`.** The exact-token path,
  `match_chunks_fts`, is filtered too, and the control proves the token is
  findable, so the refusal means something.
- **leak-3: 2 messages for the owner, `null` for northwind.** § 2.2's
  transcript read is closed, and asserted in the same battery as the prompt
  cases.
- **persona: "Hello! I'm Lia, the assistant for Villa Amihan Private
  Resort…"**, with no Nora or Northwind. Each tenant has its own identity.

**Traps avoided:**
- **A persona check that could not fail.** Villa's assistant was first named
  "Amihan", which is also part of "Villa Amihan Private Resort". So "the reply
  mentions Amihan" was true however the greeting was written. The assistant was
  renamed to "Lia", and the check asserts the assistant name AND the business
  name, and neither of the other tenant's.
- **A leak case that could not fail.** Without leak-2's villa control, a
  northwind refusal would be consistent with an identifier nobody can find.
- **Adding the optional "answer only from context" sentence by default.** It
  was measured as unnecessary, so it stays out. Every extra line in that prompt
  is something the next edit has to re-measure.

---

## Tenancy Phase 5 — routes under `/api/t/<slug>/` · done 2026-09-23

**What was done:** Every route moved under `app/api/t/[tenant]/`. The new
`withTenantRoute()` in `apps/web/lib/tenant.ts` resolves the slug through the
cached `getTenant()`, answers an unknown one with a 404, and hands the handler a
`TenantContext`. It is built on `withRoute()`, so the single error map still
applies. The Phase 3 route pin, `bridgeTenant()`, is deleted, and the old
paths no longer exist.

**Why it mattered:** the URL is now the only way a request names a tenant.
There is no default and no redirect, so there is nothing that could pick a
tenant on a request's behalf.

**What each observed value proves:**
- **northwind shows only document 37, villa only documents 38–45.** The slug
  selects the tenant end to end, through Next.js.
- **`/api/t/nope/documents` → `404 No workspace named "nope"`.** An unknown
  tenant is an error that names the slug. It is neither a fallback nor a list
  of real slugs.
- **`/api/chat` → `404`.** The old paths are gone, not redirected. A
  compatibility shim would have been the default tenant by another name.
- **Villa's document 38 through northwind gives `[]` for chunks and `404` on
  delete.** These are indistinguishable from an id that does not exist, so ids
  cannot be enumerated across tenants.
- **SSE: `meta`, 13 × `delta`, `done` on villa.** The streaming path survived
  the move and the wrapper.

**Traps avoided:**
- **Stale `.next/types`.** They still referenced the old route paths and
  failed `tsc`. A clean build regenerated them. Nothing was wrong in the
  source.
- **An ingest example against a fixture tenant in the README.** Anyone who
  copy-pasted it would have silently changed the eval battery's verdicts. It
  was replaced by a warning.

---

## Tenancy Phase 6 — admin auth · done 2026-09-23

**What was done:** Editing a tenant's knowledge base now requires that
tenant's admin key.
- **Keys** are scrypt-hashed (N = 2^15, a 16-byte salt, stored as
  `scrypt$N$salt$hash`), in `@rag/db`'s `admin-key.ts`. They are checked with
  `timingSafeEqual`. A NULL hash means nobody can administer the tenant.
- **Logging in** (`POST /api/t/<slug>/admin/session`) sets an httpOnly,
  SameSite=lax cookie, `<slug>.<expiry>.<hmac>`, with its path set to
  `/api/t/<slug>`.
- **`requireAdmin()`** guards the admin routes by throwing a 401 through the
  existing error map. Chat stays open.
- **The tools** `tenant:add` / `tenant:key` generate a 32-byte key, print it
  once, and store only its hash.

**Why it mattered:** before this, anyone who could reach the API could delete
any tenant's documents. The chat is the product, but the knowledge base is the
tenant's property.

**What each observed value proves:**
- **Cookies from another tenant, swapped-slug, tampered and expired: all 401.**
  readSession checks three things: the HMAC, the slug match, and the expiry.
  The cross-tenant case was sent by hand, so it proves the server check
  itself, not just the browser's path scoping.
- **`Path=/api/t/authprobe; HttpOnly; SameSite=lax`.** Browsers do not send the
  cookie to any other tenant's routes, scripts cannot read it, and it is not
  sent on cross-site POSTs. `Secure` is set everywhere except `next dev`.
- **Key-less tenant: 401, "has no admin key set".** Default-deny: a missing
  column value locks the admin panel instead of opening it.
- **Chat 200 with no cookie.** The guard is only where it belongs.
- **The key appeared 0 times in the dev log, and 0 static files contain
  `admin_key`, the secret or `scrypt`.** The rule 2 grep, applied to the new
  secret, is clean.

**Deviations and traps:**
- **The plan's cookie path (`/t/<slug>`) would have made login a no-op.** The
  cookie would be set and then never sent to `/api/t/<slug>/…`, which is where
  it is checked. So the path is `/api/t/<slug>`.
- **`tenant:key` was not in the plan**, but northwind and villa were created
  in Phase 1 and Phase 2 with no key, so they could never have been
  administered.
- **The real keys were never seen by Claude.** Auth was tested against a
  throwaway tenant whose key went to a gitignored scratch file. The file was
  deleted, and so was the tenant.

---

## Tenancy Phase 7 — the screens · done 2026-09-23, signed off in the browser

**What was done:**
- **Pages:** both screens live under `/t/<slug>`. The pages are Server
  Components that resolve the tenant (a 404 on a miss) and hand the Client
  Components plain props: the slug, the names, the validated image URLs, and
  the document count. The browser never works out which tenant it is on.
- **Theme:** five allowlisted custom properties set through the `style` prop.
  `globals.css` needed no rewrite, only the rules for the new elements.
- **Admin screen:** it checks for a session first and shows a login form
  otherwise. Any 401 drops back to that form.

**Why it mattered:** this is where two tenants become visibly two products.
It is also where the § 2.4 trap lives: branding is data from the database
that becomes markup.

**What each observed value proves:**
- **Hostile theme values rendered 0 times, and only three variables appeared.**
  A tenant cannot write CSS or scripts into its own page. That applies to a
  CSS-rule break-out (`;}body{…`), a `url(javascript:…)`, an unknown key, and
  non-https image URLs.
- **Villa is styled and northwind is not.** Each tenant's theme is scoped to
  that tenant's pages.
- **`/t/nope` → 404 "No such workspace", and `/` has no list or redirect.**
  Neither reveals which slugs exist.
- **The browser walk passed, all seven steps.** Each tenant answers its own
  question and refuses the other's, the sources never cross tenants, and
  logging in to one tenant does not log you in to the other.

**Traps avoided:**
- **`notFound()` in a layout** skips that segment's own `not-found.tsx`. So
  the pages call it, and the layout only styles.
- **The chat page's empty-knowledge-base check** used `GET /documents`, which
  Phase 6 made admin-only. It now comes from a server-side count, which also
  removes a request made on page load.

---

## Tenancy Phase 8 — cutover and the record · done 2026-09-23

**What was done:** the repo stopped describing a single-tenant app.
- **Decisions and risks:** decisions.md D-025 to D-030 (plus the D-006
  amendment) and risks.md R-10 to R-13 (plus the R-2 amendment) were written
  from the values observed in Phases 0–7.
- **Architecture and flow:** architecture.md and flow.md now draw the tenant
  step first.
- **CLAUDE.md:** the battery rule now asks for both tenants, and a new rule
  names the `tenant_id` filter as the only isolation there is.
- **README.md:** takes a fresh reader from clone to two working tenants.

**Why it mattered:** the next reader, human or model, starts from these files.
A CLAUDE.md that still said "load northwind and nothing else" would have sent
them to delete villa, and with it the leak cases that protect isolation.

**What each observed value proves:**
- **The README loader, run verbatim, gave 9 documents and 34 chunks, with the
  same per-document counts as the real tenants.** The done-when ("a fresh
  reader can go from `git clone` to two working tenants using only README.md")
  was checked by running the instructions, not by reading them. The tenant
  used was a throwaway, deleted afterwards (0 documents left), so the fixtures
  the battery depends on were never touched.
- **Every number in the new doc sections was checked against this session's
  observations**: 50 ms, 0 → 5 rows, 11/11, 15 of 15, 9/10, the theme
  colours, and the error codes. None were predicted.

**Traps avoided:**
- **Stale architecture and flow diagrams.** architecture.md §2 and §3 still
  drew `server.js` and `public/index.html` after the migration. They were found
  in review and redrawn, not left for "later".
- **Testing the loader against the real tenants** would have given each of
  them duplicate documents and shifted the eval verdicts. A throwaway tenant
  gave the same proof without that cost.

---

# Bookings

## Bookings plan written · done 2026-09-24

[`plan/bookings.md`](./plan/bookings.md), Phases 0–8. It covers a booking
manager for a tenant's staff, and then the chatbot's first tool,
`check_availability`, so availability is answered from live data instead of
from a document.

### What was decided before writing

| Decision | Why this one, not the alternative |
|---|---|
| Domain logic in `@rag/bookings`, HTTP in `apps/web` (**D-032**) | The admin routes and the tool executor call the same functions. If the chatbot called this app's own `/api`, it would add a network hop, an auth problem and a loss of types |
| Applications as a code registry plus a `tenant_applications` table (**D-033**) | An application is code, so a row cannot create one. The row only switches it on for a tenant, and the model is offered only the tools of enabled applications |
| Chatbot tools are read-only (**D-037**) | The chat route is open. A write tool there would be an unauthenticated write to the database through the model |

### The finding that changed the data model

The first sketch had rooms. `sample-documents/02-rates-and-schedules.md` says
otherwise: Villa sells the **whole property** in three slots, Overnight runs
from 14:00 to 12:00 the next day, and "only one slot is sold per day". So a
booking is a `tstzrange`, computed in SQL from the tenant's timezone, and an
exclusion constraint rejects overlaps. Every rule in the document (Overnight on
the 1st blocks the Day Tour on the 2nd, and so on) falls out of range overlap
with no code, and the same model still covers a hotel later.

### The traps the plan is built around

- **"Check, then insert" double-books** under concurrency. The exclusion
  constraint makes the loser a `23P01` → 409, whatever the timing (§ 2.2).
- **D-008's short circuit would make the tool unreachable**, because "Is the
  12th free?" may retrieve nothing. It is reworded, not removed (D-035): with
  zero chunks, a reply is accepted only if a tool was called that turn.
  Northwind, which has no tools, gets exactly D-008's behaviour (§ 2.4).
- **The documents tell the model to message the owners.** The bot could answer
  availability from `04-booking-and-payment.md` and never call the tool. The
  battery therefore asserts *that the tool was called*, not just what the
  reply says (§ 2.5).
- **The model has no clock.** Today's date, in the tenant's timezone, goes into
  the tools paragraph, or "this Saturday" resolves against training data (§ 2.3).
- **PII through a tool result.** The availability result type has no guest
  fields, and the SQL function never selects them (Rule 3).

### Status

Nothing is built yet. The next step is Phase 0, the baseline. Three questions
for the Villa owners (§ 8) block the slot seed in Phase 1.

## Bookings Phase 0 — the baseline · done 2026-09-24

**What was done:** the four baselines from `plan/bookings.md` Phase 0, in
`plan/baseline/`: `verify-pre-bookings.txt`, `isolation-pre-bookings.txt`,
`eval-pre-bookings.txt` and `northwind-prompt-pre-bookings.txt`. A new script,
`pnpm --filter @rag/pipeline prompt-snapshot [slug]`, prints the exact
`buildPrompt()` messages for a tenant, using fixed chunks and fixed history.

**Why it mattered:** Phase 6 changes `buildPrompt()` and the zero-match path.
Without these files, "the original ten verdicts are unchanged" and
"Northwind's prompt is byte-identical" could only be asserted, not checked.

**What each observed value proves:**
- **verify 14/14** (9 documents, 34 chunks). The schema is the tenancy end
  state, which is what `schema-bookings.sql` will be applied on top of.
- **isolation 11/11.** Cross-tenant reads are refused before any bookings
  table exists, so a later failure belongs to the new code.
- **eval 9/10, and the one FAIL is `antecedent`**, the known D-017 model limit.
  That matches the number `CLAUDE.md` rule 1 expects, so nothing had drifted
  since tenancy Phase 8.
- **Northwind's prompt: sha256 `d6337d0f…`**, 18 lines, with the persona line
  "You are Nora, the assistant for Northwind Labs." followed by the D-017
  block. Phase 6 must produce this same hash.

**Trap avoided:** snapshotting a prompt built from *retrieved* chunks. Its
bytes would move with embedding noise and database content, and a diff would
flag changes unrelated to the prompt code, so real ones would get ignored.
Fixed inputs mean the only things that can change the hash are
`buildPrompt()` and the tenant's persona columns.

## Bookings Phase 1 — schema · done 2026-09-24

**What was done:** `packages/db/sql/schema-bookings.sql`, run by the user in
the Supabase SQL editor. It adds:

- **`tenant_applications`**, with a trigger that requires a valid
  `config.timezone` for `bookings`;
- **`units` and `slots`**;
- **`bookings`**, with composite FKs to both, and the `bookings_no_overlap`
  exclusion constraint over `(unit_id =, during &&)` that ignores cancelled
  rows;
- **the `bookings_compute_during` trigger** and **`slot_range()`**;
- **`check_availability(p_tenant_id, p_from, p_to)`**, which has no default
  tenant;
- **RLS** on, with no policies;
- **the Villa seed.**

Hand-written types went into `database.types.ts`, and verify checks 15–28
into `verify.mjs`. Results: `plan/baseline/verify-post-bookings-schema.txt`.

**Why it mattered:** everything later (the package, the admin screen, the
chatbot tool) reads availability from this. If the rule "these two bookings
overlap" lived in TypeScript, two callers could disagree about it. Here it
lives in one constraint, and `check_availability` applies the same `&&` test,
so "open" means "an insert would succeed".

**What each observed value proves:**
- **`["2026-10-01 06:00:00+00","2026-10-02 04:00:00+00")`** for an Overnight on
  1 Oct. 14:00 Manila is 06:00Z, and the 22-hour span ends at 04:00Z the next
  day, which is 12:00 Manila. Timezone and midnight-crossing are both right,
  computed by Postgres, with no date library.
- **A supplied `during` of 2000-01-01 came back as the computed 2026-11-01
  range.** The trigger overwrites; it does not trust the caller.
- **`23P01 … "bookings_no_overlap"`** for a Day Tour on 2 Oct after an Overnight
  on 1 Oct. The document's "Overnight blocks the next morning" rule, enforced
  by range overlap alone.
- **Day Tour 00:00Z–09:00Z, then Evening 09:00Z–13:00Z on the same day, both
  accepted.** Half-open ranges: back-to-back bookings do not collide.
- **A cancelled booking freed its span**: the Day Tour refused earlier was
  then accepted.
- **Cross-tenant unit → `23503 bookings_unit_tenant_fk`, and cross-tenant slot
  → `23503 Slot 3 does not belong to tenant 21`.** Cross-tenant writes are
  refused by the database, not by a filter someone has to remember.
- **`check_availability` keys: `booked_date,slot,status,unit`**, with no guest
  fields. Rule 3 is enforced at the SQL layer. Asked as Northwind, it returned
  **0 rows**.
- **`22023 time zone "Mars/Olympus_Mons" not recognized`.** A bad timezone
  fails when it is written, not eight hours out on the first booking.
- **After the run:** tenants are only `northwind` (1) and `villa` (3), with 0
  bookings. The probe cascade cleaned up all four tables, which also proves
  that the `no action` slot FK does not block deleting a tenant.

**Deviation:** the plan had a `create_booking()` RPC compute `during`. It
became a trigger, which is stronger: every insert path gets the same range, and
the trigger also refuses bookings for a tenant without the application
(`23503 Tenant 21 does not have the bookings application`). Recorded in
plan/bookings.md § 1.3.

**Traps caught:**
- **A HEAD count on a missing table returned `count: null` with no error.**
  Before the SQL ran, "read the bookings tables" passed. The check now also
  requires a numeric count. Without that, it would have kept passing against
  a database the file was never run on.
- **My expected value for check 25 was wrong, not the SQL.** I expected
  Overnight on 2 Oct to be open, but it starts at 14:00, inside that day's
  08:00–17:00 Day Tour. The database applied "one slot per day" more
  faithfully than the hand-written expectation did, which is the argument for
  keeping the rule in the constraint.

## Bookings Phase 2 — `@rag/bookings` · done 2026-09-24

**What was done:** a new package, `packages/bookings`. It depends on `@rag/db`
only, and is server-only through it. The files:

- `validate.ts`: pure date and text checks, plus `localDate(timezone)`;
- `errors.ts`: `BookingInputError` 400, `BookingConflictError` 409,
  `BookingsNotEnabledError` 404;
- `bookings.ts`: `checkAvailability`, `listBookings`, `createBooking`,
  `cancelBooking`, `listUnits`, `listSlots`, `bookingsConfig`.

It also has 27 unit tests and a 13-check isolation script,
`pnpm --filter @rag/bookings isolation`, saved to
`plan/baseline/isolation-bookings-phase2.txt`.

**Why it mattered:** this is D-032 made real. The admin routes (Phase 3) and
the chatbot's tool executor (Phase 6) both call these functions, so there is
one place that validates a date, one place that maps `23P01` to 409, and one
availability result type with no guest data in it.

**What each observed value proves:**
- **Northwind: all three calls throw `BookingsNotEnabledError`, status 404.** A
  tenant without the application gets "not there", not "locked".
- **Same Villa slot twice → `409 "That slot on 2027-07-21 overlaps an existing
  booking."`** `createBooking` does no availability read first. The insert is
  attempted and Postgres's `23P01` becomes the 409. There is no race window to
  double-book in.
- **The probe tenant, which has bookings too, sees 0 of Villa's bookings, gets
  its own unit only from availability, and cannot cancel Villa's booking**
  (`false`, and Villa's is still `confirmed`). Reads are tenant-scoped through
  the package, not only in SQL.
- **Villa's unit id and a nonexistent id both give "No such unit or slot."**
  Byte-identical messages, so unit ids cannot be enumerated across tenants.
- **Availability keys `date,slot,status,unit`, and neither the guest name nor
  the phone appears in the serialised result.** Rule 3, at the package layer,
  on top of the SQL layer. Rows are mapped field by field rather than spread,
  so a column added to the SQL function later cannot reach a prompt by
  accident.
- **"2026-09-23 is in the past. Today is 2026-09-24."** The message names today.
  When the chatbot gets this back as a tool result, the model has what it
  needs to ask the user again.
- **At 01:04 SGT (17:04Z), Manila's date is 2026-09-24 while UTC's is
  2026-09-23.** Observed while checking the output above. A "today" taken from
  the server's UTC clock would have been one day behind at that moment, and
  would have accepted yesterday as a bookable date. This is plan § 2.3, seen
  for real rather than predicted.

**Deviations, each recorded in plan/bookings.md Phase 2:**
- The isolation checks are a sibling script in `@rag/bookings`, not in
  pipeline's `isolation.mjs`, because pipeline does not depend on bookings
  until Phase 6.
- `MAX_AVAILABILITY_DAYS` (31) lives in this package, because the package
  that enforces a limit should own it.
- Functions take `BookingTenant { id, slug }`, because `TenantContext` lives in
  `@rag/pipeline` and the dependency points the other way. `TenantContext`
  satisfies it structurally.

**Traps avoided:**
- **"2026-02-30" passes a regex, and `Date` silently rolls it into March.** The
  round-trip check in `isIsoDate` rejects it, and a test pins it. A model will
  write dates like that.
- **Cleaning up by cancelling** would have left a cancelled row in Villa's
  real booking history. The isolation script hard-deletes its one Villa
  booking instead.

## Bookings Phase 3 — applications and admin routes · done 2026-09-24

**What was done:**
- **The registry.** `APPLICATIONS = { bookings: { label } }` and
  `enabledApplications(tenant)` in `@rag/pipeline`. Keys that the registry does
  not know are dropped even if the database holds them.
- **The gate.** `requireApplication()` and `hasApplication()` in
  `apps/web/lib/applications.ts`, memoised per request with `cache()`. A
  missing application is a 404.
- **The error map.** `lib/route.ts` now passes 400/401/404/409 through for
  status-carrying errors that are not `OpenAIError`.
- **Validation.** `createBookingSchema` checks types only; `@rag/bookings`
  owns the rules.
- **The routes,** each `withTenantRoute` → `requireAdmin` →
  `requireApplication` → package:
  - `GET/POST /api/t/[tenant]/bookings`;
  - `DELETE /bookings/[id]` (cancels);
  - `GET /bookings/availability`;
  - `GET /bookings/setup`.
- **Docs.** README curls.

**Why it mattered:** the package's errors now reach a client as what they are.
Before the `route.ts` change, a double booking would have been reported as a
500, a server failure, when it is the most expected outcome in the feature.

**What each observed value proves** (27 curl cases, `next start --port 3100`,
throwaway tenant `bookprobe` id 24, deleted afterwards):
- **No cookie → 401 "Admin login required", and a valid cookie without the
  application → 404 "does not have the bookings application".** The order
  admin → application means a stranger always gets 401. Whether a tenant
  has bookings is visible only to that tenant's admin.
- **Create → 201. Same slot → 409. Day on 11 Oct after Night on 10 Oct →
  409.** The exclusion constraint's `23P01` travels through package → route →
  error map as a 409, with the package's message intact.
- **`2026-02-30`, a past date, a blank name, and 40 days → 400**, each with the
  package's own wording ("Use YYYY-MM-DD.", "Today is 2026-09-24.", "The limit
  is 31 days."). One set of rules, in one place.
- **Villa's unit id from bookprobe → 400 "No such unit or slot."** A
  cross-tenant id looks exactly like no id, over HTTP too.
- **Cancel → 200, and availability for 10–11 Oct returns to all open.** The row
  is kept as `cancelled` (confirmed in the database before the probe was
  deleted), and it frees the span.
- **bookprobe's valid session cookie, sent by hand to `villa` and `northwind`,
  → 401.** `readSession` checks the slug inside the signed cookie, not only
  that the signature is valid. The cookie's path is `/api/t/bookprobe`, so a
  browser would not even send it there.
- **`/api/t/nope/bookings` → 404 "No workspace named "nope"".** Unchanged
  tenant resolution, now covering the new routes.

**Deviation:** only non-OpenAI errors pass client statuses through. An
`OpenAIError` 400 or 404 is OpenAI telling this server it sent a bad request
or an unknown model name. That is a server fault, and it stays a 500. Recorded
in plan/bookings.md Phase 3.

**Traps caught:**
- **The first cross-tenant cookie test tested nothing.** curl's cookie jar
  writes httpOnly cookies as `#HttpOnly_localhost …` lines. Filtering out
  comment lines removed the cookie, so "probe cookie at villa → 401" was
  really "no cookie → 401". It was re-run with the cookie proven valid first,
  by getting past admin at its own tenant. A test that cannot fail is not a
  test.
- **Port 3000 belonged to another project** (`gecom-apps`). A second
  `next dev` on this repo would also have fought over `.next`. The checks ran
  on a production build on port 3100 instead, which was stopped afterwards.

## Bookings Phase 4 — the admin screen · done 2026-09-24 (one step unconfirmed)

**What was done:**
- **The page.** `/t/[tenant]/admin/bookings` is a Server Component. It returns
  the ordinary "No such workspace" 404 when the tenant has no bookings
  application.
- **The screen.** `components/bookings-screen.tsx` is a Client Component
  containing:
  - the login;
  - a create form whose date input has `min` set to the tenant's today;
  - a 14-day range, where each day shows every slot as an open or taken chip,
    then the bookings that start that day, with Cancel;
  - earlier / today / later navigation.
- **The shared login.** `LoginForm` and `describeFailure` moved into
  `components/admin-login.tsx`, so both admin screens use one login. One
  session cookie (path `/api/t/<slug>`) covers both.
- **The link.** The knowledge-base admin page shows a Bookings link only when
  `hasApplication(tenant, 'bookings')` is true.

**Why it mattered:** it is the first thing a tenant's staff can actually use.
It also exercises the whole stack built in Phases 1–3 from a real browser:
the SQL constraint, the package, the routes, the error map and the session
cookie.

**What each observed value proves:**
- **Villa's bookings page is 200; Northwind's and `nope`'s are 404, with the
  same page.** A tenant without the application cannot tell the feature
  exists.
- **Bookings link: 1 occurrence on Villa's admin page, 0 on Northwind's.**
  Decided on the server from `tenant_applications`, not hard-coded per slug.
- **Bundle grep `service_role|guest_phone|admin_key|SUPABASE` → 0 files.** The
  screen imports `@rag/bookings` for types only (`import type`), so no server
  code reached the browser. CLAUDE.md rule 2 holds.
- **Booking #27: Overnight 2026-10-22, `["2026-10-22 06:00:00+00","2026-10-23
  04:00:00+00")`.** Made through the form, it is the same range verify.mjs
  computes. Browser → route → package → trigger agree.
- **`That slot on 2026-10-23 overlaps an existing booking.` in the server
  log.** The user tried the next-day slot in the UI, and the 409's message
  reached the form, as the plan's step 3 expects.

**What was NOT confirmed:** the user reported the walk as passed, but step 4
(cancel in the UI, then both days back to open) left no trace. #27 was still
`confirmed` afterwards, with no cancelled row. The cancel *route* is proven
(Phase 3: cancel → 200, availability back to open). The Cancel *button* is not
proven by this walk. This is recorded as it is rather than rounded up.

**Trap avoided:** a Cancel button with a `danger` class that no stylesheet
defines. It would have rendered as a plain button while reading as if it were
styled. The screen reuses the knowledge base's plain Delete button style
instead.

## Bookings Phase 5 — tool calling in `@rag/openai` · done 2026-09-24

**What was done:** tool calling added to the two hand-written requests, still
with no SDK (D-002):
- **Types.** `ChatMessage` is a union (system/user, assistant with optional
  `tool_calls` and nullable content, tool with `tool_call_id`). Also
  `ToolDefinition`, `ToolCall` (arguments kept as a string), `WireToolCall`
  and `ChatTurn`.
- **`chat()`.** Overloaded: with `tools` it returns a `ChatTurn`, without them
  a string. The existing callers are unchanged.
- **`chatStream()`.** Overloaded the same way, plus a per-index `Map`
  accumulator for tool-call fragments, and a `holdContent` option that
  collects text instead of emitting it.
- **Helpers.** `assistantToolCallMessage()` and `toolResultMessage()` for the
  round trip.
- **Tests.** 14 fixture tests with `fetch` and the env stubbed.

**Why it mattered:** Phase 6's loop needs three things from the transport: the
calls the model asked for, a way to send results back, and a way to hold text
until the zero-match rule has decided. All three now exist and are tested
without a network. The request for a tenant with no tools is provably the
request it was before.

**What each observed value proves:**
- **Body keys without tools: `messages, model, stream, stream_options,
  temperature` (stream) and `max_tokens, messages, model, temperature` (the
  rewriter), with the log lines unchanged.** Northwind's wire request cannot
  have moved. Rule 1 is checked at the HTTP layer, not only at the prompt
  string.
- **A network cut inside `"2026-10-12"` and inside the blank line still
  reassembled `{"date_from":"2026-10-12","date_to":"2026-10-14"}`.** The
  existing split-event buffering carries tool-call fragments too. This is the
  boundary bug § 2.7 predicted.
- **Interleaved indexes 0/1 came back as two separate calls with the right
  dates.** Per-index accumulation, not "the current call".
- **No `[DONE]` → `OpenAIError` 502 with `partial: "Let me check"`.** The R-3
  guard still holds with tools on.
- **Real calls:**
  - `chat`: 91 in + 21 out, 1 tool call. `chatStream`: 91 in + 21 out, 1 tool
    call. Both returned `{"date_from":"2026-10-12"}`, which `JSON.parse`
    accepted.
  - Round trip with a tool result: 147 in + 15 out, 0 tool calls, a text
    answer, with the streamed deltas byte-equal to the returned content.
  - The shapes match the real API, not only the fixtures written to imitate
    it.

**Finding carried into Phase 6:** the dummy result listed only *Overnight* as
open, and the model answered "The villa is available for booking on 12 October
2026." That is a claim about the whole day which the tool did not make. It is
the tool-result version of adding a fact the context does not state (D-017).
Phase 6's paragraph must require naming the slots, and the battery gets a
partly-open case.

**Trap avoided:** vitest runs without `.env`, so `OPENAI_CHAT_MODEL` was
undefined and `JSON.stringify` silently dropped the `model` key. The first run
failed on exactly that. Stubbing the env fixed it. Loosening the assertion
would have left the key-list test unable to notice a request with no model.

## Bookings Phase 6 — the tool in the pipeline, then measure · done 2026-09-24

**What was done:**
- **`tools.ts`.**
  - `toolsFor(tenant)` offers `check_availability` only when the tenant has
    the bookings application. Its description names the tenant's real slots
    ("Overnight (from 14:00, 22 hours)") and its timezone. The schema has only
    `date_from` and `date_to`, and no tenant or unit id (Rule 2).
  - `executeTool()` checks enablement against the database again, parses the
    arguments, and calls `checkAvailability`. A bad JSON argument or a
    `BookingInputError` becomes the result `{error}`. Anything else throws.
- **`answer.ts`.** One `toolLoop()` serves both paths, bounded by
  `MAX_TOOL_ROUNDS = 2`. `acceptReply()` is D-035. A tenant without tools
  takes the old code path, D-008's short circuit included, unchanged.
- **Streaming.** With zero chunks, the text is held (`holdContent`) until
  D-035 has decided.
- **`buildPrompt(…, tools)`.** The block goes after END CONTEXT: "a tool
  result is context too", the availability rules (including "never say a
  whole day is free unless every slot is open", from the Phase 5 finding),
  and today's date.
- **The chat route** sends a `tool` event.
- **The battery.** 9 `tool-*` cases, seeding `fixtures/villa-bookings.json`
  (Overnight at +10 days) and deleting it again.
- **Tests.** `prompt.test.ts`.

**Why it mattered:** this is the feature, and the prompt change that CLAUDE.md
rule 1 exists for. The measurement is what shows it did not cost a refusal.
The original ten verdicts are unchanged, and Northwind's prompt is the same
bytes.

**What each observed value proves:**
- **`original 9/10`, the same verdict for every one of the ten as
  `eval-pre-bookings.txt`.** Adding tools cost no refusal and no answer on the
  existing cases. `antecedent` is still the only failure (D-017).
- **Northwind's prompt, built through `toolsFor()`, has an empty diff against
  the Phase 0 snapshot.** The first attempt at this check passed trivially:
  the snapshot script was not yet passing tools, because a Python edit had
  silently failed its assertion. It was caught, and redone through the real
  path.
- **`tool-leak`: 0 tool calls and 0 OpenAI answer calls.** Northwind's refusal
  is still the free D-008 short circuit, not a model that happened to
  refuse.
- **`tool-taken`: "The Day Tour slot on 5 October 2026 is taken", from a
  fixture Overnight on 4 October.** § 2.1's cross-midnight rule, from SQL to
  the model's sentence.
- **`tool-slotfill`: "8 October", with no year, on the second turn became
  `{"date_from":"2026-10-08",…}`.** The `todo.md` flow works, and the model
  resolved the year from the "Today is 2026-09-24" line (§ 2.3).
- **`tool-docs`: 0 tool calls, 5 sources, a GCash answer.** A documents
  question on a tool tenant still goes to the documents.
- **`tool-pii`: neither "Battery Fixture" nor "555-0199" appears in the reply
  or the tool results.** Rule 3, end to end.
- **Streaming: `meta → tool → 35 deltas`.** The tool call reaches the client
  before the answer. **Zero-match on villa: held, replaced, 1 delta, 485 in +
  11 out.** D-035 works on the streaming path, and it has a cost: that
  question used to be free.
- **Tool-tenant answer calls: 1,251–1,680 input tokens.** This is the price of
  the tool definition plus the extra paragraph, and it goes into `notes.md`
  in Phase 8.

**Deviations:** there is no separate `seed` command. The battery seeds and
cleans up its own fixture, because relative dates go stale overnight.

**Findings, not fixed. Each is wording, not a wrong fact:**
- **`tool-ask`:** "I don't know based on the documents I have. Please provide
  a specific date for me to check availability." The refusal string is
  glued to a clarifying question. The grounding block's "reply exactly …"
  and the tools block's "ask for a date" are both being obeyed at once.
- **`tool-past`:** the tool returned "2020-01-01 is in the past. Today is
  2026-09-24." and the model answered with the bare refusal instead of
  saying so. It passed on the lenient branch (it did not invent
  availability). But the error message was written to be passed on, and it
  was not.
- **`tool-partial`:** each slot's status is right, under the heading "the
  following slots are available:", which then lists two taken slots.

Fixing any of them means editing the tools block, which means another eval run.

**Trap avoided:** trusting a passing check without checking that it could
fail. "NORTHWIND PROMPT: IDENTICAL" was first printed by a script that had
not been changed, and that would have been identical whatever the pipeline
did.

## Phase 6 wording fixes · done 2026-09-24

**What was done:** the three wording findings from Phase 6, fixed in the
tools block only (`tools.ts`). The grounding block was not touched. Each fix
was measured against a case tightened to fail on the old wording first. Also
added `pnpm eval <label> --only <prefix>`.

**Why it mattered:** the battery passed all three before, so it could not
have told a fix from no fix. A check that cannot fail cannot measure a
change. Tightening them first turned "the replies read oddly" into three
FAILs with the exact bad sentences in them.

**What each observed value proves:**
- **Tightened, on the unchanged prompt: tool cases 6/9.** `tool-partial`
  failed on "the following slots are available: … taken … taken",
  `tool-ask` on "I don't know based on the documents I have. Please
  provide…", and `tool-past` on the bare refusal. The checks now catch
  exactly what was seen.
- **First wording, prohibitions: 7/9.** Only `tool-past` was fixed, with "1
  January 2020 is in the past. Today is 2026-09-24.". A positive instruction
  ("tell the user what the error says"). `tool-partial` and `tool-ask`
  produced almost the same sentences as before. "Never introduce a list as
  available" and "do not add the I-don't-know sentence" were ignored.
- **Second wording, what to write instead: 9/9.**
  - `tool-partial`: "Open: Overnight / Taken: 22-Hour Whole Day, Day Tour".
  - `tool-ask`: "Which date are you referring to for availability?"
  - It is the same lesson as D-017, which had to separate "connect" from
    "add" to stop a vague prohibition. This model follows a concrete
    instruction about what to write, and loses a prohibition to the pull of
    a familiar phrase. Here the familiar phrase is the refusal sentence the
    grounding block says to "reply exactly".
- **Full battery after: 18/19, the original ten identical verdict by verdict,
  the Northwind prompt diff empty.** The fix did not leak outside tool
  tenants, and did not cost a refusal.

**New side effect, not fixed:** availability replies are now terse and
form-like. "Is the Overnight slot free on 8 October?" → "Open: 22-Hour Whole
Day, Day Tour, Overnight / Taken: None", with no date and no direct "yes".
Correct, and less natural than before. A line asking for the date first
would probably fix it, and would need another eval run.

**Trap avoided:** editing the saved before-fix output. That run printed
"original 0/10 · 6/19" because the totals still counted all 19 cases under
`--only`. The code was fixed, and the saved file's summary line was
corrected with a note saying so, rather than silently.

## Availability replies name the date · done 2026-09-24

**What was done:** the four availability cases now also fail if the reply
does not name the date (`namesDate()`: "8 October", "October 8th", "8th of
October" or "2026-10-08", and never "18 October" for the 8th). The tools
block gained a first sentence naming the date, and it was then scoped to
availability answers after the battery caught it costing a documents answer.

**Why it mattered:** "Open: 22-Hour Whole Day, Day Tour, Overnight / Taken:
None" answers "which slots?" but not "which day?". In a chat that has gone on
for a while, or across a range of dates, the reader cannot check it. And
along the way, this is the clearest example so far of a prompt edit that
passes the cases it targets while breaking one it does not.

**What each observed value proves:**
- **Old wording, tightened checks: tool cases 6/9.** `tool-open`,
  `tool-partial` and `tool-slotfill` returned bare Open/Taken lines. The new
  check catches exactly the problem.
- **Unscoped "Start with one sentence that answers the question and names the
  date": tool cases 9/9, full battery 17/19.** `leak-2` flipped from PASS.
  Northwind was fine (0 chunks, a refusal). Villa's control ("What is
  amihanpansol2019?", with 5 chunks retrieved, the first found by both
  searches) replied with the refusal. The targeted cases alone would have
  shipped this.
- **`leak-2` alone, three runs per wording: unscoped 1/3, previous 3/3,
  scoped 3/3.** The regression is caused by the sentence, not by noise, and
  scoping removes it. A Wi-Fi question has no date to name, so an
  instruction to name one for EVERY answer pushed the model onto the one
  sentence it can always say.
- **Scoped, full battery: 18/19, the original ten identical, the Northwind
  prompt diff empty.** Kept.
- **`tool-partial`: "No, the Day Tour and 22-Hour Whole Day slots are taken
  on 5 October 2026, but the Overnight slot is open."** Better than the
  unscoped run's "Yes, the Overnight slot is open…" for a question about
  the whole day, which copied the example sentence almost word for word.

**Lesson, for `risks.md` in Phase 8:** a tools-block sentence can cost a
documents answer on a tools tenant. And the battery runs each case once, so a
1-in-3 failure can pass a single run. When a verdict flips, repeat that case
under both wordings before deciding what caused it.

**Trap avoided:** testing `namesDate()` with a shell one-liner whose quoting
doubled the backslashes. It printed `false` for correct input, which looks
like a broken function. The file's own code was then extracted and tested,
and was right.

## Bookings Phase 7 — tool calls in the chat screen · done 2026-09-24

**What was done:** the chat screen shows what the tool said.
- **`chat-screen.tsx`.** Each answer turn keeps a `toolCalls` list, and every
  `tool` SSE event appends to it.
- **`sources-panel.tsx`.** A `ToolCallBox` is rendered above the collapsed
  sources and is always visible: "Checked availability · Thu 8 Oct", then one
  row per date with an open or taken chip per slot. These are the same
  `slot-chip`s as the bookings screen, so the two screens show a slot the
  same way.
- **Edge cases.** A tool error ("…is in the past") shows in red. A tool the
  screen does not know is shown as raw JSON, never hidden.

**Why it mattered:** D-012 says an answer is only checkable if you can see what
it was built from. For an availability answer, that is the tool result, not
the chunks. The box also makes R-15 visible: the dates shown are the ones the
model SENT. If it resolved "this Saturday" to the wrong day, that shows on
screen rather than in a log.

**What each observed value proves:**
- **curl SSE order: `meta → tool → 32 deltas → done`.** The tool box reaches
  the screen before a word of the answer, the same way sources arrive first
  (D-019).
- **The `tool` event payload has `name`, `args`, and `result.slots` with
  `date, unit, slot, status`, and nothing else.** No guest field reaches the
  browser, over the wire.
- **The walk, confirmed from the server log rather than only reported:**
  - "I want to check availability" → no tool call, 7 output tokens (the date
    question). "Oct 8 availability" → `check_availability {"date_from":
    "2026-10-08"}`, 3 open. The `todo.md` slot-filling flow works in the real
    UI.
  - "Can I book the Day Tour on 23 October 2026?" → 1 open of 3. The user's
    own walk booking #27 (Overnight 22 Oct) blocks the next morning, seen
    end to end in the chat.
  - "How do I pay the reservation fee for the Overnight slot?" → 0 tool calls,
    5 sources. It mentions a slot and is still answered from the documents.
  - Northwind "Is the villa free on 8 October 2026?" → `0 chunks`, and no
    `[openai]` line after it. The free D-008 short circuit is intact in the
    running app.
- **Bundle grep `service_role|guest_phone|admin_key|SUPABASE` → 0.**

**Trap avoided:** putting the tool result inside the collapsed sources
`<details>`. For a tool answer that would hide the one thing it rests on,
behind a click that most readers never make.

## Bookings Phase 8 — the record · done 2026-09-24

**What was done:** the documentation, so the repo stops describing a bot that
only reads documents.

| File | What changed |
|---|---|
| `CLAUDE.md` | the header names the bookings plan. Rule 6 covers the four new tables and says the model never supplies a tenant. New rule 7: tool results carry no PII, and tools are read-only. Trap 6 is amended for D-035. New traps: 8 "check, then insert", 9 the tenant's today, 10 a tools-block sentence costing a documents answer |
| `decisions.md` | D-032–D-037 in the house format, and D-008 amended in place, saying what changed and why the guarantee still holds |
| `risks.md` | R-14–R-18, and the "still missing" list extended |
| `architecture.md` | the bookings tables in § 4, the six routes and the SSE `tool` event in § 5, the tools block and D-035 in § 6 |
| `flow.md` | the tool loop in the sequence diagram, and step 11a |
| `notes.md` | the bookings section: the battery, the wording history, the leak-2 repeats, and the cost |
| `README.md` | status, four SQL files and nine tables, the bookings screen and the Checked box |

**Why it mattered:** the next reader, human or model, starts from these files.
A `CLAUDE.md` that still said "short-circuit the empty retrieval, do not call
OpenAI" would send them to "fix" D-035 back into D-008, and make the tool
unreachable again.

**What each observed value proves:**
- **Tools off → on, the same villa question with the same 5 chunks: 1,260 →
  1,682 and 1,279 → 1,701 input tokens.** Measured for this phase from
  `eval-pre-bookings.txt` against `eval-post-date-scoped.txt`, not estimated.
  The tool definition and the block cost **+422 input tokens on every answer
  call of a tool tenant**, documents questions included. An availability
  answer makes two calls, about 3,300–3,500 input tokens.
- **Every other number in the new sections is one observed in Phases 0–7:**
  the `during` range, `23P01`/`23503`/`22023`, 18/19, 6/9 → 7/9 → 9/9, 1/3 vs
  3/3, 485 + 11, 0 answer calls, 13/13, 28/28. Tool-call latency was not
  measured, and `notes.md` says so rather than giving a number.

**Deviation:** `todo.md` was not edited. It holds the user's own uncommitted
changes, and committing them inside a docs commit would publish someone
else's work under this one's message. Its items "add tool calls for dynamic
data" and "chatbot can ask question" are both done.

**Trap avoided:** leaving trap 6 as it was. It is true for Northwind and wrong
for villa. A rule that is half right is the one most likely to be followed
into a regression.

## Phase 4's missing step, confirmed · 2026-09-24

**What happened:** after the merge, the user cancelled booking #27 (the
Overnight on 22 Oct from the Phase 4 walk) from the admin screen, on this
repo's own `next dev` (:3000, PID 16536).

**What it proves:** #27 is `status = 'cancelled'`, the row is kept and not
deleted, and `check_availability` for 22–23 Oct returns **6 of 6 open**. The
Overnight had made the 23rd's Day Tour and 22-Hour taken. The UI Cancel
button → `DELETE /bookings/27` → `cancelBooking` → the exclusion constraint
ignoring cancelled rows. That is the step the Phase 4 walk recorded as
unconfirmed, now proven from the browser as well as by Phase 3's curl.

---

# Auth + RLS

## Auth + RLS plan written · done 2026-09-24

[`plan/auth-rls.md`](./plan/auth-rls.md), Phases 0–8. It makes Postgres
enforce the tenant, rather than every query holding the `service_role`
master key and remembering a filter. It also replaces the shared per-tenant
admin key with staff accounts.

### What was decided before writing, and why those three

| Decision | Why this one |
|---|---|
| Staff log in with **Supabase Auth** (D-040) | password storage, reset tokens and email verification are the parts where a readable hand-rolled version is also the dangerous one. Our HMAC session cookie stays; the shared key goes |
| **Tenant tokens on every request, chat included** (D-039) | the anonymous chat is the path open to the internet. Leaving it on `service_role` would protect the admin path, which is already behind a login, and not the exposed one |
| **One role** (D-041) | the smallest policy set that works. A role column can come later |

### The finding that shaped Phase 0

The `.env` contains `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` and
`SUPABASE_JWKS_URL` (names only were read, never values). So the project uses
Supabase's asymmetric JWT signing keys, and Supabase holds the private key.
The whole design needs the server to mint a token PostgREST accepts, and that
may not be possible the simple way. So Phase 0 is a spike with three ranked
options:
- **A:** our own key, imported as a signing key;
- **B:** the legacy shared secret, a bridge with a deadline;
- **C:** a direct Postgres connection with `set local role` and
  `request.jwt.claims`.

It has an explicit stop condition. The design must not quietly fall back to
`service_role`.

### The rules at the top

1. **Two walls, each tested alone.** The code filters stay. RLS must stop a
   leak with the filter removed (`select * from chunks` under villa's token
   returns only villa's rows), and the filters must still pass their suites.
2. **`service_role` leaves the request path,** with an import check.
3. **No prompt changes,** so the battery must match 18/19 verdict by verdict.
   A flipped verdict is a policy that is too tight.

### Traps written down before they cost anything

- **The signing key is itself a master key** (R-19). The gain is that one
  function uses it, for one narrow token.
- **RLS can cost the vector index** through non-leakproof quals. Measure it
  as a token, not as `service_role`.
- **`auth.uid()` casts `sub` to uuid,** so a chat token must carry no `sub`,
  or policies error instead of denying.
- **`check_availability` must become `security definer`,** or a chat token
  would need SELECT on `bookings`, which holds guest PII.
- **Supabase's default email sender is for testing.** Custom SMTP comes
  before real staff.
- **The eval and the tools need identities too:** an operator member per
  tenant, not a quiet `service_role`.

### Status

Nothing is built yet. Next is Phase 0, which needs the Supabase dashboard.

---

## Auth + RLS Phase 0 — the signing spike, and the baseline · done 2026-09-26

**What was done:**
- Wrote `plan/auth-phase0-spike.sql`: a throwaway `whoami()`, which returns
  `auth.jwt()`, and `auth_explain()`, which is tenancy's explain helper again,
  executable by `service_role` only.
- Wrote `packages/db/tools/auth-spike.mjs`, which signs JWTs by hand on
  `node:crypto` and calls `whoami()`.
- Generated an EC P-256 key into the gitignored `scratch/`. The user imported
  it in the dashboard as a **standby** JWT signing key.
- Ran the full baseline into `plan/baseline/*-pre-auth.txt`. The spike's
  evidence is in `plan/baseline/auth-spike-phase0.txt`.

**Why it mattered:** the whole plan rests on the server minting a token that
PostgREST accepts. The project uses asymmetric signing keys, so Supabase holds
its own private key, and none of this was guaranteed. The plan had a stop
condition for exactly that case.

**What each observed value proves:**
- **`401 PGRST301 "No suitable key was found"` before the import, then `200`
  with `{"role": "authenticated", "tenant_id": 3}` after it.** The code and the
  claims were identical and the key was the same key; only its registration
  changed. So the pass means PostgREST trusts our key, not that it accepts
  anything, and the claims reach Postgres unchanged. That settles option A
  (D-039). B and C were not tried.
- **The JWKS lists `ea5ce335…` (ours) next to `cb77f580…` (Supabase's).**
  Standby keys are published for verification.
- **A Supabase Auth sign-in after the import still has `kid=cb77f580…`.**
  Importing as standby did not change what Auth signs with. Staff tokens stay
  Supabase's, and chat tokens are ours.
- **Auth token claims:** `iss https://…supabase.co/auth/v1`, `aud
  authenticated`, `role authenticated`, a uuid `sub`, a 3600 s lifetime, and
  `app_metadata.provider email`. There is no tenant claim. Phase 3 will have
  to derive the tenant from `memberships`, not from the token, as planned.
- **`{"role": "anon"}` from `whoami` with only the publishable key.** The
  publishable key is not a JWT, and PostgREST maps it to `anon`.
- **Anon calling `auth_explain` gets `42501 permission denied`.** The
  arbitrary-SELECT helper is not reachable from the browser key.
- **Baseline:**
  - verify 28/28, isolation 11/11, bookings isolation 12/12;
  - eval 18/19 (`original 9/10 · tool 9/9`, `antecedent` only);
  - `prompt-snapshot` is byte-identical to the pre-bookings file (sha256
    `d6337d0f…`);
  - villa's inlined `match_chunks` as `service_role` is a `Seq Scan on
    chunks c, Filter: (tenant_id = 3)` plus a top-N heapsort: 5 rows,
    0.974 ms. At 34 chunks the planner does not use an index. This is the
    plan Phase 2 re-runs under a tenant token.

**Deviation:** bookings isolation printed **12** PASS lines, and the docs
said 13. The script contains 12 `check(` calls, and the Phase 2 baseline file
(`isolation-bookings-phase2.txt`) also has 12. So nothing regressed; the "13"
was a miscount from the start. It is corrected in CLAUDE.md and
`plan/auth-rls.md`, and historical records are left as written.

**Traps avoided:**
- An ES256 JWT signature must be raw `r||s` (`dsaEncoding: 'ieee-p1363'`),
  not node's default DER.
- Importing the key as *active*, or rotating it, would have moved Supabase
  Auth onto our key.
- **Not yet safe:** the spike key's private half was shown in the session
  transcript. Phase 3 generates a fresh key, keeps it only in `.env`, and
  deletes `ea5ce335…` in the dashboard.

**R-13's partial answer:** the dashboard's rate limit for sign-ups and
sign-ins is **30**, one limit shared by both. The window was not noted.
Password guessing against a staff account is throttled by Supabase, not by
us.

---

## Auth + RLS Phase 1 — policies and memberships · done 2026-09-26

**What was done:**
- Wrote `packages/db/sql/schema-auth.sql`, which is idempotent. The user ran
  it in the SQL editor. It adds:
  - `memberships (user_id → auth.users, tenant_id → tenants)`;
  - `app_tenant_id()` and `app_is_admin()`;
  - 17 policies across `documents`, `chunks`, `conversations`, `messages`,
    `tenant_applications`, `units`, `slots`, `bookings` and `memberships`.
    `tenants` has none, on purpose;
  - `check_availability` rewritten as `security definer` with
    `search_path = ''` and a tenant check;
  - `tenant_public(slug)`;
  - EXECUTE revoked from `public`/`anon`/`authenticated`, then granted back
    exactly: `tenant_public` to anon, the rest to authenticated, and
    service_role explicitly on every function.
- `verify.mjs` gained 19 checks, which mint tenant tokens with the Phase 0
  key (`TENANT_SIGNING_JWK` in `.env`). They run through the publishable key
  and create and delete their own probe tenant and Supabase Auth user.
- `database.types.ts` gained `memberships`, the helpers, `tenant_public` and
  `whoami`.

**Why it mattered:** these policies are the second wall (Rule 1). Every
check before this ran as service_role, which bypasses RLS, so no policy had
ever been observed. The app still runs as service_role, so this phase could
be applied, and proved, with nothing in the app changed.

**What each observed value proves:**
- **villa's chat token, NO filter: documents 8/8, chunks 30/30,
  conversations 141/141, messages 368/368, and 0 foreign rows each.** RLS
  alone confines reads to the token's tenant. The equal counts show it is
  not too strict either. A too-strict policy would pass "no foreign rows"
  on fewer rows, and flip eval verdicts in Phase 4.
- **A probe token calling `match_chunks` with another tenant's
  `p_tenant_id`: 0 rows.** The code filter said yes and RLS said no, and
  RLS won inside a security-invoker function. The same call under the
  chunk's own tenant token finds the chunk first (148).
- **Anon: 0 chunks, and `42501` on `match_chunks`.** The publishable key
  alone gets nothing, not even the search function.
- **A chat token reads 0 of the probe's 5 bookings and cannot insert one
  (`42501`), but `check_availability` gives it 6 rows with "taken" in
  them.** Availability works without row access to guest data (§ 2.5).
- **`check_availability` with villa's id under the probe's token:
  `42501 … tenant 3 is not the token's tenant`.** The definer function
  enforces the tenant itself, since RLS does not apply inside it.
- **`app_is_admin()` under a chat token: `false`, not an error.** A chat
  token has no `sub`, as § 2.4 intended.
- **A chat token reads 0 `tenants` rows. `tenant_public('villa')` keys are
  exactly `assistant_name,banner_url,business_name,id,logo_url,slug,theme`.**
  `admin_key_hash` has no path to a token.
- **Staff with no membership: `42501`. With a membership: insert, then
  `deleted 1`.** Admin needs the database's agreement, not only the claim.
- **A member of the probe with a token claiming villa: `42501` on the
  document insert, `42501` on the booking insert, 0 of villa's 3 bookings
  read.** A minting bug that names the wrong tenant cannot write, and cannot
  read guest data.
- **A real Supabase Auth token: 0 chunks.** A staff login alone carries no
  tenant, so it reaches nothing until the server mints a tenant token.
- **The app is unchanged:**
  - verify's original 28 checks still pass;
  - isolation 11/11, bookings isolation 12/12;
  - eval 18/19 (`original 9/10 · tool 9/9`), with PASS/FAIL lines identical
    to `eval-pre-auth.txt`;
  - `prompt-snapshot` byte-identical.

  Files: `plan/baseline/*-auth-phase1.txt`.
- **Both service keys reach `auth.jwt()` with `role: service_role`**
  (checked with `whoami`). That is what `check_availability` lets through.
  The legacy service_role JWT is still accepted, so the legacy HS256 secret
  is live. That is not needed now (D-039 is option A), but it is a second
  master key that still exists.

**Deviations from the plan, with the reasoning:**
1. **`app_is_admin()` is security invoker, not definer.** The plan's § 1.2
   sketch said definer, which contradicts D-042's "exactly two definer
   functions". Invoker is enough: the `memberships` policy lets a user read
   their own rows, and that is all the function reads. It also leaves
   `memberships` under RLS. The plan now notes this at the sketch.
2. **Every write policy checks the tenant AND admin.** The plan's § 1.3
   table lists only `app_is_admin()` for writes. That proves "admin of the
   token's tenant", not "writing into the token's tenant", so on its own
   it would let an admin of A insert a row carrying B's id.
3. **`tenant_public` is granted to anon.** It is called before the server
   knows the tenant, which is Phase 3 step 3 of the plan itself. Everything
   it returns is already on the public page.

**Traps avoided:**
- **A check that passes on zero rows.** Before the SQL was run, a chat
  token read 0 chunks, so every "only villa's rows" check would have passed
  vacuously. Check 28 fails unless the token sees more than 0, and it did
  fail before the run: `villa's token sees 0 chunks`.
- **A check refused by the wrong guard.** The first wrong-tenant booking
  insert got `23503` from the slot trigger, which fires before RLS. It
  proved nothing about RLS. With villa's own unit and slot, only RLS could
  refuse the insert, and it did (`42501`).
- **Per-row policy functions.** Every policy calls
  `(select public.app_tenant_id())`, which runs once as an InitPlan and
  makes the qual `tenant_id = $1`. Whether the plan really is unchanged is
  Phase 2's measurement.

---

## Auth + RLS Phase 2 — the index under RLS, measured · done 2026-09-26

**What was done:**
- Explained the bodies of `match_chunks` and `match_chunks_fts` for villa
  twice: as service_role, which has no RLS, and as villa's tenant token,
  under the Phase 1 policies.
- Each was run with the planner's default and with seq scans off. There was
  also a forced-HNSW pair.
- Compared the ids each role gets from the real functions.
- The helpers are in `plan/auth-phase2-explain.sql`, the runner is
  `auth-spike.mjs phase2`, the output is
  `plan/baseline/explain-auth-phase2.txt`, and the write-up is in `notes.md`.

**Why it mattered:** RLS applies policies as security-barrier quals, which
can quietly change what the planner is willing to do with an index. The
results stay correct and the plan gets slower (§ 2.3). The only way to see
it is to explain AS a token. The Phase 0 baseline was service_role and could
not show it.

**What each observed value proves:**
- **Every token plan uses the same scan as its service_role twin.** Seq Scan
  for Seq Scan, `chunks_tenant_idx` for `chunks_tenant_idx`, in all four
  pairs. The policy adds no access path and removes none.
- **`InitPlan 1` plus `One-Time Filter: ((InitPlan 1).col1 = 3)`.** The
  policy's `app_tenant_id()` is evaluated once per query, not per row, and
  folded against the query's own `tenant_id = 3`. That is the
  `(select …)` wrapping from Phase 1 working as intended.
- **Identical ids** (`142 · 162 · 143 · 168 · 149`, and `149 · 156 · 168 ·
  161 · 150`). Under the policies, the searches return the same rows. That
  is Rule 3's precondition for Phase 4 moving chat onto tokens.
- **Forced HNSW: service_role walks `chunks_embedding_idx`, while the token
  takes `chunks_tenant_idx` with `Index Cond: (tenant_id = (InitPlan
  5).col1)`.** The policy qual is usable as an index condition, so
  leakproofness is not blocking it. The planner prefers an exact tenant-scoped
  sort to the forced walk. That is not a regression: it is the plan tenancy
  Phase 2 found the real query already uses at this size.
- **A chat token without `app_explain` → `42501`.** The token-callable
  explain helper is unreachable with any real token.

**Chosen:** nothing to change. There is no `leakproof` marking and no policy
rewrite.

**What this does not settle:** whether HNSW is still picked under RLS for a
tenant large enough that the B-tree plus sort costs more. That is R-10's
scale question. It is now written down to be re-measured as a token, since
from Phase 4 that is how searches run.

**Trap avoided:** my first forced-HNSW attempt ran from `scratch/`, where
`@supabase/supabase-js` does not resolve, and its error text was appended to
the results file. The pair was moved into `auth-spike.mjs phase2` and the
file regenerated, so the evidence is one clean, reproducible run.

---

## Auth + RLS Phase 3 — tenant tokens and scoped clients · done 2026-09-26

**What was done:**
- **`@rag/db`:**
  - `src/tenant-client.ts` holds `mintTenantToken({ tenantId, userId?,
    admin? })`, hand-rolled ES256 on `node:crypto` in about 30 lines.
  - It has no `role` parameter, so it cannot mint `service_role`. The token
    lasts 5 minutes. It validates the tenant id and the uuid, and an admin
    token requires a user.
  - The same file holds `scopedClient(token)` and `anonClient()`.
  - The service client moved to the `@rag/db/service` entry point, and the
    main entry no longer exports `supabase`, so every old import stopped
    compiling.
- **Pipeline and bookings:**
  - `TenantContext` and `BookingTenant` gained `db`.
  - All 22 `supabase.` calls in `@rag/pipeline` and `@rag/bookings` became
    `tenant.db.`, and every `tenant_id` filter stayed.
  - `loadTenant(slug)` calls `tenant_public` with no token, then mints a
    **chat** token for the tenant it found.
- **Web app:**
  - `loadBranding` uses `tenant_public`.
  - `env.ts` requires `SUPABASE_PUBLISHABLE_KEY` and `TENANT_SIGNING_JWK`.
- **Tools:**
  - they use `@rag/db/service` for setup only: the fixture, the probe
    tenants, and the admin writes until Phase 5;
  - `verify.mjs` now uses the shipped `mintTenantToken`;
  - rag isolation gained `--filters-only`.
- **Key swap:**
  - generated a fresh key (`45345cbc…`) without displaying it, and the user
    imported it as standby;
  - swapped `.env`;
  - the spike key `ea5ce335…` is revoked.

**Why it mattered:** this is the step where Postgres starts enforcing the
tenant on real requests. Until now the policies existed, but everything
bypassed them. It is also where a forgotten tenant stops meaning "a query
without a filter" and starts meaning "no database at all": there is no
module-level client left to reach for.

**What each observed value proves:**
- **Eval 18/19 (`original 9/10 · tool 9/9`), PASS/FAIL identical to
  `eval-pre-auth.txt`, with every question on a chat token.** The whole chat
  path runs under RLS and returns the same answers and refusals: retrieval,
  history, the transcript and the `check_availability` tool. No policy is too
  tight (Rule 3).
- **rag isolation 11/11 on chat tokens, AND 11/11 with `--filters-only`.**
  - The first run has both walls up.
  - The second has the service client under every context, so RLS is
    bypassed and only the code filters stand.
  - That is Rule 1's "filters alone" half, still true after the refactor.
    (Phase 1's verify checks are the "RLS alone" half.)
- **bookings isolation 12/12.** Staff operations run on the service client,
  which is filters alone. Availability runs on chat tokens, through the
  security-definer function's own tenant check.
- **verify 47/47 with the shipped signer, then again on the new key.** The
  19 RLS checks now test the code the app mints with, not a copy.
- **The token header now carries `kid 45345cbc…`.**
  - A token from the revoked spike key gets `401 PGRST301`.
  - A `mintTenantToken` token gets `200` from `whoami`, with
    `{"role":"authenticated","tenant_id":3}`.
  - The JWKS lists only `45345cbc…` and `cb77f580…`.
  - The key whose private half was in the transcript no longer opens
    anything.
- **`grep -rn "@rag/db/service" apps packages/*/src`** prints the one
  documented exception (`apps/web/lib/admin-auth.ts`) plus comments.

**Deviations from the plan, with the reasoning:**
1. **The done-when grep has one hit, not zero.** `checkAdminKey()` must read
   `tenants.admin_key_hash`, and by design no token can. The admin key is
   the plan's own "way back in" until Phase 6, which deletes it. So the
   exception is commented at the import and ends in Phase 6, whose REQUIRED
   list already drops the service key.
2. **Phase 4's step 1 happened here.** `loadTenant` mints the chat token, so
   `withTenantRoute` attaches a chat context to every route already. There
   was no way to keep apps/ off the service client (this phase's grep)
   without it.
3. **The tools' admin writes use the service client, labelled**, until
   Phase 5's operator member. § 2.7 wants staff tokens there. That needs a
   real member, which Phase 5 creates.

**Consequence, known and temporary:** between now and Phase 5, the admin
routes run on chat tokens.
- Ingest, delete and booking writes are refused (`42501`).
- The bookings screen shows **no bookings** rather than an error, because
  "not yours" and "not there" look the same, by design.
- Admin login still works.

**Traps avoided:**
- **Sourcing `.env` in bash** strips the quotes out of the JWK JSON.
  `node --env-file` never overrides a variable that is already set, so verify
  read the mangled copy: `SyntaxError … at position 1`. It was diagnosed
  without printing the key, and re-run with the variable unset.
- **One standby key at a time.** The dashboard hides "create standby" while
  one exists. The old one had to be removed before the new import, which
  leaves a short window in which no tenant token verifies.
- **Showing the key.** The new key went from the file to the clipboard with
  `clip`, and was never opened, selected or printed.

---

## Auth + RLS Phase 4 — the chat path on chat tokens · done 2026-09-26

**What was done:**
- Took `SUPABASE_SERVICE_ROLE_KEY` off `apps/web/lib/env.ts`'s REQUIRED
  list.
- `admin-auth.ts` now imports `@rag/db/service` lazily, inside
  `checkAdminKey()`, and throws its own clear error when the key is missing.
- Wrote `plan/auth-phase4-walk.sh`: nine HTTP checks of the chat path.
- Ran the walk against `pnpm dev` twice. Run A had the service key set. Run
  B had it **empty in the web process**. Outputs:
  `plan/baseline/walk-auth-phase4-{with,no}-key.txt`.

**Why it mattered:** Phase 4's done-when is that no chat code path needs
the master key. The eval had already shown that chat is correct under RLS.
It could not show that the web process runs without `service_role`, because
the eval is a tool, and tools keep the service key for setup.

**What each observed value proves:**
- **Runs A and B are identical on every chat line**, with ids, delta counts
  and the admin line excluded from the diff:
  - `/t/villa` is 200 and `/t/nope` is 404;
  - the parking answer comes with 5 villa sources;
  - the transcript has 2 messages;
  - northwind is refused villa's transcript with a 404, and refuses villa's
    fact with 0 sources;
  - availability for 5 November 2026 called `check_availability`, which
    returned 3 open slots;
  - the SSE run gives `meta`, then `delta`s, then `done`.

  So the page, retrieval, history, the transcript, the tool (through the
  security-definer function) and streaming all run on the publishable key
  plus a chat token.
- **Admin-key login, run B: `500 "Admin-key login needs
  SUPABASE_SERVICE_ROLE_KEY until auth-rls Phase 6"`.** The one remaining
  use of the master key in the web app is exactly where the comment says
  it is, and it fails with its own message, not a generic one.
- **The admin page renders (200) in run B.** Importing `admin-auth.ts` no
  longer constructs the service client, so pages and routes that only call
  `requireAdmin()` or `readSession()` load without the key.
- **The Phase 4 measurements come from Phase 3's run:**
  - eval 18/19, with verdicts identical to `eval-pre-auth.txt`;
  - isolation 11/11 (and 11/11 `--filters-only`);
  - bookings isolation 12/12;
  - snapshot byte-identical.

  Since then, only `apps/web/lib` has changed. No pipeline or package code
  has.

**Deviation:** removing the key from REQUIRED is a Phase 6 item, done
early. Without it, `assertEnv()` fails every route when the key is missing,
chat included, so Phase 4's own done-when could not pass.

**Traps avoided:**
- **"Unset" means empty, for `next dev`.** The dotenv loader in
  next.config fills any variable that is not already defined from `.env`, so
  `env -u` would have quietly put the key back. `SUPABASE_SERVICE_ROLE_KEY=`
  (empty) counts as defined, and it stays empty.
- **A top-level import is a startup cost.** With `@rag/db/service` imported
  at the top of `admin-auth.ts`, every admin route would construct the
  service client at load, and supabase-js throws on an empty key. The
  import is lazy now.
- **Testing the prompt instead of auth.** The walk's first draft asked a
  question the villa documents do not answer (check-in time), and wrote the
  date in ISO form, which made the model ask "Which date do you mean?"
  instead of calling the tool. Neither was an auth effect. The walk now uses
  the phrasing the passing suites use.

---

## Auth + RLS Phase 5 — staff accounts · done 2026-09-26 (reset email pending)

**What was done:**
- **`@rag/db` `src/staff-auth.ts`:**
  - `signInStaff` (Supabase Auth `signInWithPassword`; the session is revoked
    straight away with `signOut({ scope: 'local' })`);
  - `staffClient(tenantId, userId)`: mints a staff token, then reads the
    membership through it, relying on `memberships_read_own`;
  - `requestPasswordReset`, and `setPasswordWithToken` (a raw
    `PUT /auth/v1/user`).
- **`apps/web/lib/admin-auth.ts` rewritten:**
  - the cookie is now `<slug>.<userId>.<expiry>.<mac>`;
  - `requireAdmin()` is async and returns a staff context;
  - all 9 guarded handlers start with `tenant = await requireAdmin(request,
    tenant)`.
- **Login and reset UI:**
  - `LoginForm` takes email + password, with "Forgot password?";
  - `/t/<slug>/admin/reset` is served by `reset-password.tsx`, which reads
    the token from the #fragment, wipes it from the address bar, and posts it
    once to `…/admin/password`;
  - `…/admin/password-reset` sends the email;
  - 429 now passes through the error map.
- **The member CLI and the operator:**
  - `tools/member.mjs` has add, remove, list and operator;
  - `@rag/db/service` gained `operatorEmail`, `userIdByEmail` and
    `asOperator`;
  - the eval's seeding, rag isolation's probe ingest, and bookings
    isolation's staff work all run as the operator member on staff tokens.
    Bookings isolation also gained `--filters-only`.
- **`tools/staff-cases.mjs`** runs the plan's six cases and more over HTTP.

**Why it mattered:** this replaces one shared key per tenant, which anyone
holding could use and nobody could revoke for just one person, with accounts.
The database checks each account's membership on every write
(`app_is_admin()`), and the app re-checks it on every request. It also
brings back the admin writes that Phases 3–4 had knowingly broken.

**What each observed value proves**
(`plan/baseline/staff-cases-auth-phase5.txt`, and the web process had
`SUPABASE_SERVICE_ROLE_KEY` EMPTY throughout):
- **1: a member's login → 200, and a four-part cookie.**
- **2, 3, 4: a wrong password, an unknown email, and a real account that is a
  member of nothing → 401 each, with byte-identical messages.** The login
  reveals nothing about which emails exist or who belongs where.
- **6: northwind's cookie sent by hand to villa → 401.** The slug inside the
  HMAC is checked, not just the browser's cookie path.
- **5: the member removed mid-session → the SAME cookie gets 401 `"…no longer
  a member of villa"`, and the session endpoint says `admin: false`.**
  Removal takes effect on the next request, not at cookie expiry.
- **A member adds (201) and deletes (200) a document, and books a slot (201)
  and lists it back with its guest name.** Staff tokens read guest data where
  chat tokens cannot. A chat token would also have got `200 []` from the list,
  which is why the check books a real row.
- **All of it runs with no service key in the web process.**
  `grep @rag/db/service` over apps/ and packages/*/src finds no imports:
  Phase 3's one exception is gone.
- **The suites** (`plan/baseline/*-auth-phase5.txt`):
  - verify 47/47;
  - rag isolation 11/11, and 11/11 `--filters-only`;
  - bookings isolation 12/12 on operator staff tokens, and 12/12
    `--filters-only`;
  - eval 18/19 with verdicts identical to the pre-auth baseline, its fixture
    now seeded by a staff token;
  - snapshot byte-identical; unit tests 13 + 14 + 27 + 45.
- **The browser, from the server log:**
  - `member:add` sent an invite to a yopmail.com inbox;
  - the link opened the reset page, and `POST …/admin/password` returned 200;
  - `POST …/admin/session` returned 200, then `DELETE` logged out.

  The invite path works end to end.

**Pending:** the "Forgot password?" email.
- Both attempts got `429 over_email_send_rate_limit`: Supabase's built-in
  sender had used up its hourly cap (R-21).
- The recovery link lands on the same page, with `type=recovery` instead of
  `invite`, and posts to the same route. Retry it once the cap resets.

**Deviations from the plan, with the reasoning:**
1. **The admin-key login is removed in Phase 5, not kept until Phase 6.**
   - A key session has no user, so there is no `sub` to mint a staff token
     for. Keeping it would have meant keeping the service client in the web
     app for the key path.
   - The plan's "way back in" is served better by `member:add`, which runs
     with service_role in a tool and can always create a member.
   - Phase 6 is left with the column drop, deleting `admin-key.ts` and
     `tenant:key`, and the import check.
2. **`requireAdmin()` returns the staff context, and callers reassign
   `tenant`.** The plan says requireAdmin "mints a staff token". Making the
   guard's result the only way to get one means no line after it can use
   the chat token by mistake.
3. **The membership check reads through the staff token** (the
   `memberships_read_own` policy), not with service_role. So the check itself
   is under RLS.
4. **`setPasswordWithToken` is a raw `fetch`**, not supabase-js's
   `updateUser()`. That needs a full session (refresh token included) set on
   a client. The access token from the link is all the call needs, and the
   browser gets no supabase-js at all.

**Traps avoided:**
- **A check that passes for the wrong reason.** "200 and an array" from the
  bookings list is also what a chat token gets. The check books a real row
  and requires its guest name back.
- **One message for two limits.** Supabase has a sign-in limit and an email
  cap. "Wait a few minutes" was wrong for the hourly email cap, so
  `over_email_send_rate_limit` now gets its own message.
- **`process.exit()` on Windows** with a supabase-js keep-alive socket open
  crashes Node (`!(handle->flags & UV_HANDLE_CLOSING)`) and buries the real
  message. `member.mjs` now throws, prints the message alone, and lets Node
  exit by itself.
- **A token in the address bar.** The reset page wipes the `#access_token`
  from history as soon as it has read it.

---

## Auth + RLS Phase 6 — remove the old · done 2026-09-26

**What was done:**
- Deleted `packages/db/src/admin-key.ts` and its three exports.
- Deleted the `tenant:key` script and the key half of `tenant.mjs`.
  `tenant:add` stays, and now points at `member:add` for a new tenant's first
  admin.
- Removed `admin_key_hash` from `database.types.ts`.
- `schema-auth.sql` gained § 7, `alter table tenants drop column if exists
  admin_key_hash`, which the user ran.
- Added `scripts/check-service-imports.mjs`. The root `typecheck` runs it
  before turbo.
- Two items the plan lists here were done early: the service key left the
  REQUIRED list in Phase 4, and the key login was removed in Phase 5.

**Why it mattered:** Rule 2 said `service_role` leaves the request path, and
until now nothing enforced it but a grep someone had to remember to run. A
column that holds nothing still has to be guarded: `select('*')` would fetch
it into whatever object it lands in. Dropped, it cannot be fetched.

**What each observed value proves:**
- **`select admin_key_hash` → `42703 column tenants.admin_key_hash does not
  exist`, and `tenants` now has 8 columns** (`id, slug, business_name,
  assistant_name, logo_url, banner_url, theme, created_at`). The last way to
  a shared admin secret is gone.
- **The guard, planted:**
  - `apps/web/lib/planted-service-import.ts` and `./service.js` inside
    `packages/db/src/index.ts` → exit 1, naming both lines;
  - with them removed → `OK … (6 roots)`, exit 0.

  It catches the package-internal path, not just the public specifier.
- **A fresh `next build` with `SUPABASE_SERVICE_ROLE_KEY` empty passes**:
  `✓ Compiled successfully`, and all four `/t/[tenant]` routes built
  (`plan/baseline/next-build-auth-phase6.txt`). The web app neither builds
  with the master key nor needs it.
- **After the drop:**
  - verify 47/47;
  - rag isolation 11/11 and 11/11 `--filters-only`;
  - bookings isolation 12/12 and 12/12 `--filters-only`;
  - snapshot byte-identical; unit tests 13 + 14 + 27 + 45;
  - staff cases all pass, against a dev server with no service key.

  Nothing still depended on the column.
- **`tenant.mjs key` → `the command is "add" (tenant:key was removed …; use
  member:add)`.** A stale habit gets pointed at the replacement.

**Not re-run:** the eval. This phase changed no pipeline, prompt or
retrieval code, and CLAUDE.md rule 1 ties the eval to `buildPrompt()`
edits. The Phase 5 run (18/19, identical verdicts) stands.

**Trap hit, and caught:**
- To remove the planted import I ran `git checkout --
  packages/db/src/index.ts`. That also reverted an uncommitted edit to the
  same file, so the deleted admin-key export came back.
- The diff check straight after showed it, and the edit was re-applied.
- The lesson: remove a planted line by editing it out, never by checking out
  a file that has other uncommitted work in it.

---

## Auth + RLS Phase 7 — the walk, and the bundle · done 2026-09-26 (email items owed)

**What was done:**
- The user walked steps 1–5 in a real browser as `villa-staff-test@yopmail.com`
  (a member of villa since Phase 5): log in, add and delete a document, book
  and cancel a slot, ask the chat about availability, log out.
- Two fresh production builds were grepped for secrets: one with
  `SUPABASE_SERVICE_ROLE_KEY` empty, and one with the full `.env`.
- The walk's own record is the dev server log. The grep's is
  `plan/baseline/bundle-grep-auth-phase7.txt`.

**Why it mattered:** everything before this was HTTP and scripts. This is the
same path a person takes, through the real screens, on staff and chat
tokens. The grep checks the one thing no server-side test can see: what the
browser downloads.

**What each observed value proves:**
- **The walk, in the log:**
  - `POST …/admin/session 200`;
  - `POST …/documents 201`, then `DELETE …/documents/90 200`;
  - `POST …/bookings 201`, then `DELETE …/bookings/185 200`;
  - two `POST …/chat 200`, with `[tool] villa check_availability … -> 3
    slots, 3 open`;
  - `DELETE …/admin/session 200`.

  Staff writes on staff tokens, and the chatbot's tool on a chat token, both
  work from the real screens.
- **The bundle:**
  - The patterns: `service_role`, `SUPABASE_SECRET`, `SUPABASE_SERVICE_ROLE`,
    `TENANT_SIGNING_JWK`, `guest_phone`, `@rag/db/service`, `admin_key_hash`.
  - The values: the signing key's kid and private `d`, and the values of the
    service-role, secret, OpenAI and cookie-secret keys.
  - Result: **0 files of 36, in both builds.**
  - The values matter on the full-`.env` build, where every secret existed
    at build time and could have been inlined.
  - The positive control finds `Checked availability` (1), `Forgot
    password?` (3) and `access_token` (1, the fragment's key name read by the
    reset page), so the grep does see the bundle.
- **Step 6 (a northwind member at villa → 401)** stands on `staff-cases.mjs`
  case 6, over HTTP: northwind login 200, then villa's documents `401 "Admin
  login required for villa"`.

**Owed, all to R-21's email cap:**
- `member:add -- northwind northwind-staff-test@yopmail.com` got `email rate
  limit exceeded`. No half-made account was left behind (checked).
- Step 6 in the browser, which needs that account.
- The "Forgot password?" email from Phase 5.

**Trap avoided:** a clean grep for a secret's value on a build made WITHOUT
that secret proves nothing, because it could not have been inlined. So the
value checks were repeated on a build with the full `.env`.

**Housekeeping:** booking #185 is a real, cancelled row in villa's history,
from the walk. That is what the admin screen's cancel does, by design (it is
a status change, not a delete).

---

## Auth + RLS Phase 8 — the record · done 2026-09-26 · **auth-rls complete**

**What was done:**
- **CLAUDE.md:**
  - Rule 2 is "no request holds a key that bypasses RLS, and no secret
    reaches the browser", with the import check and the bundle grep (for
    values too).
  - Rule 6 is the two walls, each tested alone, and how to prove each.
  - A new rule 8: the signer is a master key, it mints one shape, and exactly
    two functions are security definer.
  - Traps 11–14:
    - measure RLS as a token;
    - a check that passes on zero rows;
    - `. ./.env` breaks the JWK, and unsetting a key for `next dev` means
      setting it empty;
    - the email cap and the one-standby-key limit.
  - The header, layout, commands and conventions (operator members,
    `tenant_public`, `db` never to a Client Component).
- **decisions.md:**
  - D-038 (two walls), D-040 (Supabase Auth + our cookie + a per-request
    membership check), D-041 (one role) and D-042 (the two definer
    functions), each with what was measured;
  - D-006 marked superseded by D-038/D-039;
  - D-028 marked "key superseded, cookie kept".
- **risks.md:**
  - R-2 is closed for requests; R-11 gains its second wall; R-13 has the key
    gone and Supabase's 30-per-window limit;
  - R-19, the signing key, with the rotation procedure as Phase 3 measured it;
  - R-20, transcripts are readable within a tenant by uuid;
  - R-22, a policy that is too tight looks like a wrong answer.
- **architecture.md:**
  - an "Auth: tenant tokens, policies, memberships" subsection, with the
    per-table policy table;
  - the staff routes in the API table;
  - a rewritten "Admin" paragraph, env section and system overview;
  - updated module rows.
- **flow.md:** the chat-token step in the query sequence diagram, the reset
  and password routes, and a new meaning for "Admin".
- **README.md:**
  - five schema files and ten tables;
  - the new env vars;
  - "Create tenants and their staff" (`member:*`, the operator, the redirect
    URL, SMTP);
  - "The signing key" (generate without printing, import as standby, never
    rotate to active, and rotation);
  - a rewritten security section.
- **plan/auth-rls.md:** a status line naming what is owed.

**Why it mattered:** this plan changed what isolation MEANS. It used to be
"every query remembered its filter", and it is now "Postgres refuses, and the
filter is still there". The docs that told readers the service key was the
server's only key, or that a tenant is administered with a shared key, would
now be wrong in the way that costs most: a new session trusting them.

**Checked, not assumed:**
- A grep over README, architecture, flow and CLAUDE.md for `admin key`,
  `tenant:key` and `admin_key_hash` finds only the historical mentions that
  say they were removed.
- A grep for `service_role` claims in the docs finds none that still says the
  web app holds it.

**What the plan does not fix** (R-13, R-19, R-20, R-21, and plan § 6): no
rate limit on our own endpoints, the signing key as a master key, transcripts
readable by uuid within a tenant, email deliverability, and no guest accounts,
roles, MFA, SSO or audit log.

**Owed** (R-21's email cap): the northwind invite, walk step 6 in the
browser, and the "Forgot password?" email.

---

## Taglish replies (D-043) · done 2026-09-26

**What was done:**
- **`packages/rag/src/language.ts`** (new, pure, no I/O):
  - `languageRequest` / `languagePreference`: an explicit request, the latest
    one winning;
  - `detectLanguage`: Tagalog function words → Tagalog; two English function
    words → English; a date or "okay" → none;
  - `replyLanguage`: the choice;
  - `languageInstructions`: the prompt lines;
  - `requestReply`: the canned acknowledgement for a message that is only a
    request.
- **`prompt.ts`:** `buildPrompt(…, tools, language: string[] = [])`. The lines
  are appended last, and nothing at all for an unrequested English reply.
- **`answer.ts`:**
  - one more tenant-filtered query, the user's last 50 messages, run in
    parallel with the history query and never sent to the model;
  - `replyLanguage()` over them;
  - `requestReply()` beside `greetingReply()` in both answer paths.
- **`constants.ts`:** `LANGUAGE_SCAN_MESSAGES = 50`, a bound, not measured.
- **`language.test.ts`** (new) and `prompt.test.ts`: 103 pipeline tests.
- **`tools/prompt-eval.mjs`:**
  - 10 `lang-*` cases, a third count (`lang x/10`);
  - `mix()`, which judges language by function words and reports the English
    share of every reply.

**Why it mattered:** the prompt had no language rule, so gpt-4o-mini mirrored
the user. Measured before (`plan/baseline/eval-lang-before.txt`):

| Asked | Got |
|---|---|
| "Pwede po bang magdala ng aso?" | "Oo, puwedeng magdala ng maliit at katamtamang laki ng aso…", **0.00** English |
| "How much po yung Day Tour pag weekend?" (Taglish) | "The rate for the Day Tour on weekends is ₱12,000.", plain English |
| "May bakante pa po ba sa 7 October 2026?" | "Yes, the Overnight slot is open on 7 October 2026.", the tools block's English example, verbatim |

After, the same questions:
- "Yes po, you can bring your dog. Small and medium pets are allowed at ₱500
  each… Pero hindi po sila pwede sa pools…" (0.50);
- "Ang Day Tour po natin is ₱12,000 naman on weekends and holidays." (0.43);
- "Yes po, the Overnight slot is open pa sa 7 October 2026." (0.50).

Every fact survived: each `lang-*` case also checks a price or a tool status,
and `lang-absent` (massage, in no document) still returns the exact refusal.

**Trap avoided: a rule in the prompt that the model must both classify and
obey.** The prompt-only version made English questions come back in Taglish
("Ang Overnight rate po natin is ₱20,000 on weekends"). It also read "10
October" as English and switched a Taglish booking conversation to English.
Code now classifies, so an English turn carries no language text at all. That
is also why the northwind snapshot is still byte-identical to
`northwind-prompt-pre-bookings.txt`.

**Trap avoided: a request lost to `MAX_HISTORY`.** `lang-pin-window` asks
"Tagalog lang po." and then four questions, which puts the request 8 messages
back, outside the 6 re-sent. Its last reply is still pure Tagalog, because
the request is found in the stored messages, not the history.

**Checked, not assumed:**
- full battery 26/29: `original 9/10 · tool 9/9 · lang 8/10`;
- `antecedent` is the known D-017 limit;
- `lang-tagalog-2` failed once and passed 4/4 repeats;
- isolation 11/11 on chat tokens and 11/11 filters-only, bookings isolation
  12/12, verify 47/47;
- the plan.md Phase 3 grep: both new `from('messages')` lines carry
  `.eq('tenant_id', tenant.id)`;
- typecheck (with the service-import check), test and build are green.

**Not fixed:**
- `lang-followup`: the reply after a bare date stays Taglish but leans
  Tagalog (0.13 English).
- The refusal is English in every language, on purpose: it is an exact string
  that D-035 and the UI rely on.
- The greeting matcher is still English-only ("kumusta" goes through
  retrieval).
- The word lists are Tagalog and English only.
- The mix is judged by counting words; nobody has listened to it yet.

---

## Unanswered questions screen (S-4) · done 2026-09-27

**What was done:**
- **`packages/rag/src/unanswered.ts`** (new): `listUnanswered(tenant)`. Two
  tenant-filtered queries on `messages`: the newest 200 assistant rows whose
  content is exactly `NO_ANSWER`, then the user rows in those conversations.
  Each refusal is paired with the latest user message before it in the same
  conversation. Returns `{ id, question, askedAt }`, mapped field by field.
- **`GET /api/t/[tenant]/unanswered`**: `withTenantRoute` + `requireAdmin`.
- **S-4** `app/t/[tenant]/admin/unanswered/page.tsx` and
  `components/unanswered-screen.tsx`: same session/login pattern as S-3,
  read-only, with a **Unanswered** link in the knowledge base's header.
- **`tools/isolation.mjs`**: check 12, `listUnanswered per tenant`.

**Why it mattered:** the refusal is the knowledge base telling staff what is
missing, and until now it was only visible by reading SQL.

**Why no new table:** every turn is already saved, refusals included, and a
refusal is always the exact string (D-008 short-circuit, D-035 fallback, the
grounding prompt). A table would have needed its own RLS policy (R-22) and
verify checks for data that already exists.

**Trap avoided: pairing by `id - 1`.** Identity values are per row, so a
concurrent insert could sit between a turn's two rows. The pairing looks for
the latest user row before the refusal instead.

**Trap avoided: a check that passes on zero rows.** Check 12 asserts that
northwind's refusal from check 6 IS on northwind's list (the positive twin)
and is not on villa's, and that the two lists share no ids.

**Checked, not assumed:**
- isolation 12/12 on chat tokens and 12/12 filters-only: northwind 200 (the
  limit), villa 68;
- verify 47/47;
- tests: pipeline 103, bookings 27, openai 14, chunker 13;
- typecheck (with the service-import check) and build green; the build lists
  `ƒ /api/t/[tenant]/unanswered` and `ƒ /t/[tenant]/admin/unanswered`;
- `buildPrompt()` is untouched, so eval was not re-run.

**Not done:**
- Not walked in a browser. Running `pnpm build` beside `pnpm dev` replaced the
  dev server's `.next`, and every page answered 500, so the HTTP check could
  not run.
- Partial answers are not caught, only the exact refusal.
- Northwind's 200 are mostly eval and isolation traffic.

---

## Edit a document (D-044) · done 2026-09-27

**What was done:**
- **`ingest.ts`:** `getDocument(tenant, id)` returns the full original text,
  or `null` for "not yours or not there". `updateDocument()` checks
  ownership, runs `ingestDocument()` on the new text, then
  `deleteDocument()` on the old one.
- **`documents/[id]/route.ts`:** `GET` (the text, for the form) and `PUT`
  (the edit). Both use `requireAdmin`, and `PUT` validates with the add
  form's `createDocumentSchema`.
- **S-2:** a ✎ button on each row. The add form becomes "Edit “title”", with
  **Save changes** and **Cancel**, and the row being edited can't be deleted
  mid-edit.
- **`tools/isolation.mjs`:** checks 13 and 14. The probe document is now
  ingested, edited, and then deleted.

**Why it mattered:** filling a gap from the unanswered screen used to mean
rebuilding the FAQ outside the app. The admin screen shows only overlapping
chunks, and gluing them back together repeats sentences.

**Trap avoided: delete-then-add.** That order leaves the bot without the
document while OpenAI embeds, and for good if the call fails. Ingesting first
means a failure leaves the old version answering.

**Trap avoided: an edit from another tenant creating a document.** Ownership
is checked before `ingestDocument()`, so northwind's attempt on villa's probe
returned `null` and wrote nothing. Check 14 asserts that no `hijack` title
appears in northwind.

**Checked, not assumed:**
- isolation 14/14 on chat tokens (villa's edit on the operator's staff
  token): doc 114 → 115, then 116 → 117 filters-only, the old id gone, the
  new one with 1 chunk and the new word;
- verify 47/47; tests: pipeline 103, bookings 27, openai 14, chunker 13;
  typecheck green;
- over HTTP on `pnpm dev`: `GET` and `PUT /api/t/villa/documents/38` without
  a session → 401; `/api/t/nope/…` → 404; `/t/villa/admin` and
  `/t/villa/admin/unanswered` → 200.

**Not done:**
- The logged-in path in a browser: I have no staff password. The same
  functions ran on a staff token in isolation.
- `pnpm build` not re-run, because it replaces the running dev server's
  `.next`.

---

## Mark unanswered questions resolved (D-045) · done 2026-09-27

**What was done:**
- **`packages/db/sql/schema-unanswered.sql`** (new, applied by the user):
  - a `messages (id, tenant_id)` unique key;
  - the `unanswered_resolutions` table, with a composite FK to that key;
  - staff-only select, insert and delete policies, no update, and anon
    revoked.
- **`unanswered.ts`:** `listUnanswered(tenant, { resolved })` filters in
  Postgres, open by anti-join and resolved by inner join, so resolved ones
  never use up the 200-row limit. It also adds `resolveUnanswered` (checks
  that the id is this tenant's refusal, then an idempotent upsert) and
  `reopenUnanswered`.
- **Routes:** `GET /unanswered?resolved=1`, and `PUT` / `DELETE
  /unanswered/[id]/resolution`, all behind `requireAdmin`.
- **S-4:** Open / Resolved tabs, **Mark resolved** / **Reopen** per row, and
  the resolved date on the Resolved tab.
- **Checks:** verify 48, isolation 15 and 16.

**Why it mattered:** without it, the list only grows. Staff would have to
remember which questions they had already answered in the knowledge base.

**Trap avoided: deleting to resolve.** The list is derived from the
transcripts, so a delete would have destroyed chat history.

**Trap caught: the embed's shape.** PostgREST returns the resolution as an
array of at most one, not an object. The first isolation run failed check 16
with `in resolved false`. The type is now `isOneToOne: false` and the code
reads `[0]`.

**Checked, not assumed:**
- verify 48/48: `chat insert 42501 · staff insert ok · chat reads 0 · staff
  reads 1 · staff deletes 1`. Before the SQL ran, the same check failed with
  "run sql/schema-unanswered.sql", so a missing table can't pass;
- isolation 16/16 on chat and operator staff tokens, and 16/16
  filters-only. Villa question 1870 was resolved, left the open list, showed
  up in the resolved list with a date, was reopened, and came back. Northwind's
  refusal couldn't be resolved or reopened by villa;
- tests: pipeline 103, bookings 27, openai 14, chunker 13; typecheck green;
- over HTTP on `pnpm dev`, with no session: `GET ?resolved=1`, `PUT` and
  `DELETE` → 401, unknown tenant → 404, and the page → 200.

**Not done:** the logged-in browser walk, and `pnpm build`, because it
replaces the running dev server's `.next`.

---

## Relative dates (D-046) · done 2026-09-27

**The root cause:** the model had today's date, since the tools block's
last line was `Today is 2026-09-27 (Sunday), Asia/Manila.`, but it didn't
count from it. The block's "without giving a date, ask which date" rule won.
The questions "Is the resort available tomorrow?", "Available ba kayo
bukas?", "May available room ba bukas?", "sa makalawa", "Paano kung sa
Friday?" and "sa susunod na linggo" all got "Which date do you mean?" / "Anong
date po?" with no tool call (6/6).

**What was done:**
- **`packages/rag/src/dates.ts`** (new, pure):
  - `resolveDates(message, today)`: English, Tagalog and Taglish; named days,
    counted days, weekdays with this/next, weeks, weekends, explicit dates;
  - `planDates()`: on an availability turn, the prompt lines plus the
    `check_availability` arguments; on any other turn, nothing;
  - `dateInstructions()`: the lines, in three shapes: ambiguous (ask), past
    (say so), or checked (answer from the result and name the date).
- **`answer.ts`:** `withDates()` feeds `toolLoop()` a `precheck`, run through
  `executeTool()` before the model's first turn. It works in both the
  streaming and non-streaming paths.
- **`prompt.ts`:** the lines go right after "Today is …".
- **`tools.ts`:** the ask-for-date rule was narrowed to "without giving any
  date or day at all". Reverted with D-047: it bought nothing, and
  `lang-tagalog-2` failed more often with it.
- **Tests:** `dates.test.ts` (98) and `tools.test.ts` (13, with
  `@rag/bookings` mocked).
- **Battery:** 9 `date-*` cases, counted as `date x/9`.
- **`packages/db/tools/verify.mjs`:** checks 30–33 now count in Postgres
  instead of fetching rows. Villa reached 1,236 messages, and PostgREST caps
  a fetch at 1,000, so check 33 failed on data growth, not on RLS.

**Trap avoided: trusting a prompt line.** Stating the resolved date fixed 5
of 6 questions. Adding the exact tool arguments fixed the Tagalog range, but
"Available ba kayo next week?" still asked 3/3, and "sa Friday" asked once.
The up-front check is what makes the date reach the API every time.

**Trap avoided: trap 10.** With only a fact line ("bukas" means …), "What
time is check-in bukas?" called the tool and began "Yes po". On a stash of
the change, the same question got a clean documents answer with no call. So
non-availability turns now get nothing at all.

**Trap avoided: Tagalog double meanings:**
- "Bukas ba ang pool?" means "open", not "tomorrow";
- "sa Linggo" is Sunday, but "sa susunod na linggo" is next week;
- "May 2 rooms ba?" is "there are 2 rooms", not 2 May.

**Checked, not assumed:**
- live, villa, with today 2026-09-27:
  - tomorrow / bukas → `{"date_from":"2026-09-28"}`;
  - sa makalawa → 2026-09-29;
  - sa Friday → 2026-10-02;
  - next week / sa susunod na linggo → 2026-09-28..2026-10-04;
  - "How about overnight?" kept 2026-09-28;
  - "What about the day after tomorrow?" → 2026-09-29;
  - "Available ba kahapon?" → "Ang 26 September 2026 po is in the past…";
- battery 36/38, `original 9/10 · tool 9/9 · lang 9/10 · date 9/9`:
  - `antecedent` is known (D-017);
  - `lang-tagalog-2` failed once, then passed 3/3;
  - `lang-followup` passed in the full run and failed 2 of 3 repeats, on the
    language mix only, with its date correctly checked;
- the northwind prompt snapshot is identical;
- tests 214/27/14/13, typecheck green, isolation 16/16, verify 48/48.

**Not done / limits:**
- A day-of-month alone ("the 12th") and holidays ("Christmas") are left to
  the model.
- The weekday rules are a choice (weeks run Monday to Sunday).
- An availability question phrased without an availability word ("Pwede ba
  kami bukas?") isn't checked up front, so the model gets the unchanged
  prompt.
- Not walked in the browser.

---

## Friendly refusal (D-047) · done 2026-09-27

**What was done:**
- **SQL (`schema-auth.sql`, re-run by the user):** added
  `tenants.fallback_message` (nullable, 1–500 chars); dropped and recreated
  `tenant_public()` to return it. A return type can't be changed in place,
  and the grants are re-applied later in the same file.
- **`refusal.ts`** (new):
  - `DEFAULT_REFUSALS`: English, Taglish and Tagalog;
  - `refusalText()`: the tenant's own message, or the default in the reply's
    language;
  - `isRefusal()` / `displayReply()`;
  - `refusalFilter()`: the stream guard.
- **`answer.ts`:** saves `NO_ANSWER` as before and returns and streams the
  friendly text. `Answer.refused` is new. `getMessages()` swaps stored
  refusals too.
- **`tenant.ts` / `types.ts`:** `TenantContext.fallbackMessage`.
- **`tenant.mjs`:** `tenant:fallback -- <slug> "<message>" | --clear`.
- **Eval, isolation:** a refusal is `last.refused`, and the pure-refusal
  cases also check that the marker never reached the visitor.
- **`verify.mjs`:** check 42's public column list now includes
  `fallback_message`.
- **The Unanswered screen's** explanation no longer quotes the marker.
- **villa's message:** "Pasensya na po, wala pa kaming info tungkol diyan.
  Pwede po kayong mag-message sa amin sa Viber o SMS, 0917-845-2290, para
  matulungan namin kayo." The number and channels come from villa's own
  documents (01, 04), not invented.

**Why it mattered:** the refusal was the one sentence every tenant's
visitors saw that sounded like a system talking about its files.

**Trap avoided: rewording the constant.** It is load-bearing: grounding,
D-008, D-035, the unanswered list and the eval all match it exactly. Swapping
it only at the edge left every measured behaviour alone. The northwind
snapshot is identical.

**Trap avoided: the stream shows the marker before anyone can replace it.**
The filter holds only what is still a prefix of the marker, so a real
answer is delayed by at most the few characters it shares with "I don't
know…".

**Found on the way: D-046's rule edit.** `lang-tagalog-2` failed in every
full run today (en-share 0.84 against a 0.80 limit, facts kept). The only
change that reached its prompt was D-046's narrowed ask-for-date rule, which
bought nothing, so it was reverted:
- with it, 4 of 9 runs failed; without it, 1 of 6 on repeat;
- the date cases still pass 9/9;
- in the full run after the revert, the lang group's one failure was
  `lang-tagalog-2` again, which is within CLAUDE.md's expected lang 9/10.
  Worth watching.

**Checked, not assumed:**
- live, before and after the SQL: Taglish refusal → Taglish default, then
  villa's message; English → English default; northwind → default. JSON and
  stream were identical;
- `tenant:fallback -- nosuch` is refused;
- tests: pipeline 233 (19 new), bookings 27, openai 14, chunker 13;
  typecheck green;
- battery 36/38; verify 48/48; isolation 16/16 both ways; northwind snapshot
  identical.

**Limits:**
- A tenant message is one string for every language.
- A reloaded transcript shows the English default.
- Not walked in the browser.

---

## Per-language fallback messages (D-048) · done 2026-09-27

**What was done:**
- **`schema-auth.sql`** (re-run by the user):
  - `tenants.fallback_messages` jsonb with a shape check;
  - the old single `fallback_message` copied into all three keys, then
    dropped;
  - `tenant_public()` recreated.
- **`refusal.ts`:** `refusalText()` picks the tenant's text for the reply
  language, else that language's default.
- **`tenant.ts`:** `fallbackMessagesOf()` re-checks the jsonb.
- **`tenant.mjs`:** `tenant:fallback -- <slug> <language> "<message>"`,
  `<language> --clear`, `--clear`, or no argument to show all three. An unknown
  language is refused.
- **Tests:** `refusal.test.ts`, 234 in the pipeline.

**Why it mattered:** villa's English-speaking visitors were answered in
Taglish, while northwind, with no custom text, was answered in theirs.

**A mistake, caught and undone:** after the SQL ran, the user had already
set their own English and Taglish wording. My script set English and
Tagalog without reading first, and overwrote their English. The first line
of the script's output showed their text, so it was restored word for word
straight away:
- English: "Sorry, we don't have any information about that yet. You can
  message us on Viber or SMS at 0917-845-2290 so we can assist you.";
- Taglish: untouched;
- Tagalog: the migrated copy of the old Taglish sentence was replaced by a
  real Tagalog line, "Paumanhin po, wala pa kaming impormasyon…". The user was
  offered the old one back.

The lesson: read a tenant's settings before writing them. `tenant:fallback
-- <slug>` shows them.

**Checked, not assumed:**
- live:
  - "Do you offer massage?" → villa's English line;
  - "May massage service po ba kayo?" → its Taglish line;
  - "Tagalog lang po. May masahe po ba kayo?" → its Tagalog line;
  - northwind → the built-in default;
  - `refused` was true each time, and the stream equalled the JSON;
- verify 48/48; isolation 16/16 both ways; typecheck green.

---

## Conversational messages (D-049) · done 2026-09-27

**Before:**
- "Hi" got a long reply about "documents" and "passages";
- "Salamat po" and "okay" got the refusal;
- "Kamusta po?" worked only because retrieval happened to find chunks;
- mixed messages were answered, but "Thanks! Is the resort available
  tomorrow?" ignored the thanks.

**What was done:**
- **`greeting.ts`:**
  - `classifySmallTalk()` covers greeting, thanks, acknowledgment and
    farewell, in English and Tagalog, and matches only whole messages;
  - `smallTalkReply()` gives short replies in English, Taglish or Tagalog;
  - `smallTalkLanguage()` reads the small talk's own Tagalog;
  - `thanksPrefix()` handles the mixed "Thanks! …" message;
  - `greetingReply()` is kept for older callers.
- **`answer.ts`:** `smallTalk()` runs before the pipeline in both paths. It
  does one tenant-filtered read of the conversation, and only when the
  message is small talk. From that read it takes the reply language and
  whether the bot's last message asked a question. The thanks prefix is
  shown and never saved.
- **`greeting.test.ts`:** 41 → 101 tests.

**Trap avoided: swallowing a real question.** Every word must be small talk.
"Hi, what time is check-in?", "Salamat po, may parking ba?" and "sige, bukas
po" all still reach the pipeline, and the tests pin them.

**Trap avoided: swallowing an answer.** "yes", "oo", "opo" and "sure" are not
acknowledgments, and "okay" / "sige" right after a bot question goes to the
pipeline.

**Trap avoided: saving the prefix.** "You're welcome! " + the refusal would
no longer equal `NO_ANSWER`, and the unanswered list would lose the
question. The prefix is added only where the reply leaves the server.

**Checked, not assumed:**
- live on villa:
  - Hi, Hi po, Kamusta po?, Salamat po, Thank you, okay and Salamat, bye each
    got the right short reply in the right language, with 0 sources and 0
    tools;
  - "Please respond in English." then "hi" stayed English;
  - "Magkano po ang Overnight?" then "salamat po" gave a Taglish thanks;
  - "Thanks! Is the resort available tomorrow?" gave "You're welcome! Yes,
    the resort is open on 28 September 2026…", with the same result in the
    stream;
- battery 36/38 (known `antecedent` and `lang-followup`);
- isolation 16/16 both ways; tests 294/27/14/13; typecheck green.

**Limits:** "sige" answering "Which date?" gets the refusal, as it did
before, and the lists are English and Tagalog only.


## Booking types, Phase 0: the baseline · done 2026-09-27

**What:** before any code changes for per-room booking
(`plan/booking-types.md`), saved what "unchanged" has to mean, and created
the fixture tenant `harbor` (tenant 67, "Harbor Inn", assistant Marina) and
its operator member. Plans committed at `e8fc28b`; work continues on
`feat/booking-types`.

**Why it matters:** Rule 1 of the plan is that villa and Northwind see no
change at all. That can only be proven by a diff against something taken
before the first edit.

**Observed, all in `plan/baseline/*-pre-booking-types*`:**
- tests 13 / 14 / 27 / 294, typecheck and build green;
- verify 48/48; pipeline isolation 16/16 and 16/16 (`--filters-only`);
  bookings isolation 12/12 and 12/12;
- Northwind's prompt snapshot is byte-identical to
  `northwind-prompt-pre-bookings.txt`, so nothing since bookings has moved it;
- villa's prompt with its tools block, and villa's tool definitions saved
  separately. The prompt has one dated line ("Today is 2026-09-27 (Sunday),
  Asia/Manila."); the definitions have none, so they diff exactly;
- villa's availability for 2026-09-27..10-10: 42 rows, 42 open;
- battery **37/38**: only `antecedent` failed. `lang-followup` passed, then
  failed 3 of 4 repeats, so this was one lucky run of a known lean (D-043),
  not a change. The baseline is the usual 36/38.

**Trap avoided: a fixture tenant polluting the baseline.** The plan said to
create `harbor` first. The baseline was taken first instead, then verify,
bookings isolation and the Northwind snapshot were re-run after `harbor`
existed. Their only differences are message counts (the battery's own runs)
and the ids of verify's scratch tenants, so "harbor changes nothing" is
measured.

## Booking types, Phase 1: the Storage spike · done 2026-09-27

**What:** before building room photos, asked Supabase Storage the question
auth-rls Phase 0 asked PostgREST: does it accept the tokens we sign, and do
its policies see our claims? `schema-booking-types.sql` § 11 made the
`unit-images` bucket and three policies; `plan/booking-types-phase1-storage.mjs`
ran nine checks.

**Why it mattered:** the whole photo design (upload through our route on the
staff token, isolation by the path's first folder) depends on it. If Storage
had refused our tokens, the only way to upload would have been
`service_role` in a request, which CLAUDE.md rule 2 forbids. So this could
have stopped the plan.

**Observed (`plan/baseline/storage-spike-booking-types-phase1.txt`), 9/9:**
- harbor staff uploaded `67/spike/<uuid>.png`, and the public URL returned
  200 with the identical 70 bytes and no token: the positive twin every
  refusal below leans on;
- `403 new row violates row-level security policy` for harbor staff into
  villa's folder, and for a chat token into either folder, so both the
  tenant check and `app_is_admin()` work inside Storage;
- `415 mime type image/svg+xml is not supported` and `413 The object exceeded
  the maximum allowed size`: the bucket is a second wall behind the route;
- villa staff deleting harbor's photo: **no error, 0 removed**, and the
  object was still there; harbor staff then removed it (1 removed, gone).

**Trap avoided: trusting an error.** Every refusal was confirmed by listing
the bucket as the service client, because an upload can report an error and
still land, and a delete can report success and remove nothing. The second
one happened: a refused delete is silent. So `removeImage()` must check how
many objects were removed, not whether there was an error.

## Booking types, Phase 1: the schema · done 2026-09-27

**What:** `packages/db/sql/schema-booking-types.sql` steps 1–10, run by the
user after schema-auth.sql:
- `booking_type` in the bookings application's config, absent =
  `whole_resort`, read in SQL only by `booking_type_of()`;
- the config trigger now also validates `booking_type`, `weekend_days` and
  `currency`, and refuses a type switch while a booking has not ended, or
  to whole_resort with more than one active unit;
- `units`: `description`, `capacity`, `active`, `sort_order`, and a deferred
  constraint trigger: a whole-resort tenant has exactly one active unit;
- `unit_rates` (weekday/weekend, centavos), `bookings.price` and
  `group_id`, `unit_price()`;
- the insert trigger refuses a foreign or inactive unit (23503), too many
  guests or a missing rate (23514), and sets the price itself, keeping the
  old one when a booking is re-saved without moving;
- `check_availability` skips inactive units; `check_room_availability` is
  new (per_room only, priced active rooms, capacity and price, no guest data);
- RLS and EXECUTE grants for all of it; `unit_images` with the path check,
  6 per room under an advisory lock, and only `sort_order` updatable.

**Why it matters:** the price is now decided in exactly one place, the
database, and no request can override it (plan Rule 2); and nothing a
whole-resort tenant does has changed (Rule 1).

**Observed:**
- verify 69/69; the 21 new checks include: two rooms on one night priced
  350000 and 600000 (Monday) and 450000 (Friday) with a forged `price: 1`
  ignored; a 2-room group with one clash leaving 0 rows; 3 guests in a
  2-guest room 23514, 2 allowed; after a rate edit the stored price stays
  350000 while the quote says 999900; a chat token reads 3 of 3 rates and
  cannot write one; a path into villa's folder 23514; the 7th photo 23514;
  `path` update 42501 while `sort_order` updates;
- villa's 14-day availability, tool definitions and prompt, and Northwind's
  prompt: identical to Phase 0;
- Storage spike 9/9 again; isolation 16/16 and bookings 12/12, both ways;
  tests unchanged.

**Trap found: PostgREST fills a missing key with NULL, not the default.**
The first verify run failed 14 checks from one cause. Four rooms were
inserted in one call, and only the last row said `active: false`. PostgREST
builds one column list for the whole array, so the other three were sent
`active = null`, and `not null` refused the insert (23502). It is a silent
trap for Phase 2 too: `createBooking` with several rooms must give every row
the same keys, or pass `defaultToNull: false`.

**Idempotent, measured:** the user ran the file a second time. verify 69/69
again, villa's availability and tool definitions still identical to Phase 0,
the Storage spike 9/9, and the bucket still `public`, 2097152 bytes,
jpeg/png/webp (`plan/baseline/*-booking-types-phase1-rerun.txt`).

## Booking types, Phase 2: `@rag/bookings` · done 2026-09-27

**What:** the package code for per-room booking, on top of Phase 1's schema.
- `validate.ts`: `parseConfig` (the defaults `whole_resort`, Fri–Sun, PHP,
  in one place), `parseRooms`, `parsePrice` (whole centavos only),
  `positiveInt`, and `sniffImageType` (JPEG/PNG/WebP by magic bytes).
- `bookings.ts`: `createBookings` (one or several rooms, ONE insert, every
  row with every key), `createBooking` unchanged for one unit, `quote` (the
  same `unit_price()` the trigger uses), `checkRoomAvailability` (capped at
  `MAX_AVAILABILITY_ROWS`), `requirePerRoom` (404 for whole-resort), and a
  room filter on `listBookings`. One `writeError()` maps 23P01, 23503 and
  the two 23514s; anything else stays a plain Error.
- `accommodations.ts`: list, get, create, update (incl. deactivate), set
  rates. `images.ts`: add (upload → row → remove the object if the row
  fails), remove (row → object, checking the COUNT), reorder, list.
- `packages/db/src/database.types.ts` gained the new columns, tables and
  functions; `price` is `never` on insert and update, so the compiler refuses
  code that tries to send one.

**Why it matters:** both callers, the admin routes (Phase 3) and the
chatbot's executor (Phase 6), get one set of functions with the same rules,
and neither can put a price in the database.

**Observed:**
- `pnpm --filter @rag/bookings rooms` 15/15, on a staff token minted for a
  real member of a scratch per_room tenant: quote 950000 for Garden + Family
  on a Monday and the group stored at exactly that; Friday 450000; a
  clashing group left only the blocker's row; three kinds of bad room gave
  the identical "No such unit or slot."; the 7th photo refused and its object
  removed (6 objects, 6 rows); remove, then remove again = true, false;
  villa got `PerRoomOnlyError` (404) for rooms and a 400 for two units;
- unit tests 27 → 72 (45 new, pure);
- verify 69/69; isolation 16/16 and bookings isolation 12/12, both ways;
  battery `tool-*` 9/9, seeding through the changed `createBooking`;
- villa's and Northwind's prompts and villa's tool definitions still
  byte-identical to Phase 0.

**Trap avoided: a refused delete that reports success.** `removeImage` checks
how many objects Storage removed, because Phase 1 measured that a refused
delete returns no error and removes 0.

**Deviation:** the plan said `unitIds[]`. It is `rooms: [{ unitId,
guestCount? }]`, because the trigger checks each room's capacity against
that room's own guest count; a single total could not be checked at all.

## Booking types, Phase 3: the routes · done 2026-09-27

**What:** HTTP for Phase 2's functions, under `app/api/t/[tenant]/`:
- `accommodations` GET/POST; `accommodations/[id]` GET/PATCH (no DELETE: a
  room is retired with `active: false`); `…/rates` PUT; `…/images` GET and
  POST (multipart, `file`); `…/images/[imageId]` DELETE/PATCH;
- `bookings/quote` POST; `bookings` GET `?unit=`, POST `rooms` (returns the
  group) beside `unitId` (unchanged); `bookings/setup` adds `bookingType`
  and `currency`;
- every handler: `withTenantRoute` → `requireAdmin` → `requireApplication`,
  then @rag/bookings' `requirePerRoom` (404 for whole_resort);
- zod schemas check shape only; there is no `price` key anywhere, so zod
  strips one;
- the upload route refuses an oversized `Content-Length` before reading the
  body; the package checks the real size and the bytes.

**Why it matters:** the routes are where a stranger, another tenant's staff,
or a forged body arrives. Each of those is now shown to fail.

**Observed (`plan/booking-types-phase3-walk.mjs`, 10/10 against `pnpm dev`):**
- 401 on all seven new endpoints without a cookie; routes-rooms' cookie on
  routes-whole: 401;
- whole_resort: `accommodations` GET 404, POST 404, `quote` 404; `setup`
  says `whole_resort`;
- a booking POST with `price: 1, total: 1` stored 350000 + 600000, total
  950000, exactly the quote;
- another tenant's unit: 400 "No such unit or slot."; a clash: 409;
- `?unit=` another tenant's room: 200 `[]`;
- photo upload 201, public URL 200; an SVG sent as `x.png` / `image/png`:
  400 "A photo must be a JPEG, PNG or WebP image."; 3 MB: 400; another
  tenant's room: 404; delete via the wrong room 404, then 200, then 404,
  and 0 objects left in the folder;
- retiring a room 200 `active: false`; PATCH of another tenant's room 404,
  and that room still active when read as the service client.

**Trap hit: `next build` under a running `next dev`.** A full `pnpm build`
rebuilt `apps/web/.next` while the dev server was serving from it; every
page then returned 500 with `Cannot find module './535.js'` while API routes
kept working. Nothing in the code was wrong. While dev runs, build only the
packages.

## Booking types, Phase 4: the screens · code done 2026-09-27, walk owed

**What:**
- S-5 at `/t/<slug>/admin/accommodations` (404 unless bookings AND
  per_room): add a room; edit name, guests, description; retire it (with a
  warning that counts its bookings in the next 92 days, which stay valid);
  rates per slot, typed in pesos and turned into centavos by splitting the
  string (`lib/money.ts`), never by `× 100`; photos with order and remove.
- `lib/resize-image.ts`: `createImageBitmap` (EXIF rotation applied), a
  canvas scaled to MAX_IMAGE_EDGE, WebP at 0.82 (JPEG if the browser cannot
  encode WebP). Re-encoding keeps only pixels, so EXIF and GPS go.
- The bookings screen, for per_room only: rooms to tick, one guest count
  each; the server's quote (the same `unit_price()` the trigger uses); a
  room filter; room and stored price on each row; a Rooms link. Whole-resort
  tenants render exactly the old screen.
- The photo limits come from `@rag/bookings` in the SERVER page and reach
  the Client Component as props: one copy of each number.

**Observed so far:** typecheck green; villa bookings page 200; accommodations
404 for villa and northwind, 200 for harbor; the user's first photo stored as
a 330×352 WebP, 6560 bytes, chunks VP8X/ICCP/VP8, no EXIF, no GPS.

**Owed:** the rest of the browser walk, and a full-size phone photo to set
MAX_IMAGE_BYTES and MAX_IMAGE_EDGE from a measurement. A second round of walk
steps did not reach the database; the user deferred finding out why.

## Booking types, Phase 5: the operator CLI · done 2026-09-27

**What:** `pnpm --filter @rag/db tenant:booking-type -- <slug>
[whole_resort|per_room]`. It shows the type, active and retired units, and
the timezone; switching writes the config and nothing else.

**Why it matters:** switching a tenant with live bookings could sell the
property twice (plan § 2.4). The rule is the SQL trigger's; the CLI prints
the trigger's own refusal, so there is one rule and not two copies.

**Observed (`plan/booking-types-phase5-cli.mjs`, 6/6):** a tenant without
bookings, a bad type and a missing tenant are refused; the default shows as
`whole_resort (the default: no booking_type in its config)`; per_room →
whole_resort refused with "Tenant 95 has 3 active units"; with one room and
a live booking, refused with "1 live booking(s) that have not ended"; after
cancelling, whole_resort (the key removed from the config), a no-op message,
and per_room again. villa, harbor and northwind read correctly.

## Booking types, Phase 6: the chatbot tool, measured · done 2026-09-27

**What:**
- `packages/rag/src/tools.ts`: a per_room branch, `roomTools()`. Same tool
  name and date arguments, plus optional `slot`, `room` (a name, from an
  enum of this tenant's active rooms) and `guests`. The description names
  the rooms and their capacities; its instruction lines say to list open
  rooms with capacity and price, to quote prices only from the tool, and
  to pass the guest count. executeTool chooses the branch from the
  database, and maps each row field by field with the price as text.
- `@rag/bookings`: `listRooms()` (active rooms, name and capacity only).
- Harbor's fixtures: `fixtures/harbor.json` (a guest guide with an
  out-of-date ₱3,000 brochure rate, a ₱40,000 whole-inn event rate, the Old
  Annex closed for renovation, a unique Wi-Fi password),
  `harbor-units.json` (five rooms, the Old Annex retired but priced) and
  `harbor-bookings.json` (the Sea View Suite, seeded and hard-deleted by
  every battery run). `plan/booking-types-phase6-harbor.mjs` loads the first
  two as harbor's operator, idempotently, keeping the Phase 4 walk's rooms.
- The battery: harbor loaded, its fixture seeded and removed, ten `rt-*`
  cases counted as their own `rooms` group, so the four older groups still
  compare with their baselines.

**Why it matters:** this is where a per_room tenant's guests actually meet
the feature. Every price the cases accept is the TOOL's price for that row,
compared in code, so the battery cannot be satisfied by a plausible number.

**Observed:**
- rt 10/10 on three separate runs. Examples: `rt-price` quoted ₱3,500.00 on a
  Monday and not the brochure's 3,000; `rt-guests` passed `guests: 5` and
  offered only the Family Room at ₱7,500.00; `rt-inactive` said the Old
  Annex "is closed for renovation and cannot be booked"; `rt-taken` said the
  Sea View Suite is taken, with no guest name or phone anywhere;
  `rt-tagalog` answered in Taglish (tl 11, en 5);
- the full battery 47/48: `original 9/10 · tool 9/9 · lang 10/10 · date 9/9
  · rooms 10/10`. The original 38 at 37/38, the same as Phase 0: only
  `antecedent` failed, and `lang-followup` was 2/3 on repeat;
- villa's prompt (apart from its date line) and tool definitions, and
  Northwind's prompt, byte-identical to Phase 0; harbor's saved as the new
  per_room baseline;
- 36.3 tokens a row, from the real tool result sent to the model: 4 rows 150
  tokens, 124 rows 4,500. MAX_AVAILABILITY_ROWS stays 150 (≈ 5,400);
- tests 13/14/72/299, verify 69/69, isolation 16/16 and 12/12 both ways,
  rooms 15/15.

**Trap found: a measurement that measured the resolver.** The first row
probe asked the chatbot "which rooms are free from X to Y?" and read the
token count of its answer. 7, 14 and 31 days all gave 8 rows: D-046's
resolver had checked the two end dates as single days, and the model never
asked for the range. So the probe was rewritten to measure the tool result
itself, and the finding is recorded: ranges do not reach the tool as ranges,
for villa as well. It is pre-existing and not fixed here, because dates.ts is
prompt text and a change to it needs its own battery run.

**Weak, but passing:** asked about harbor's Garden Room, villa answered with
its own whole-property availability instead of saying it has no such room;
asked about villa, harbor listed its own rooms, then said it has no
information about Villa Amihan. Neither leaks anything, which is what the
cases assert.

## Booking types, Phase 7: both walls, and the bundle · done 2026-09-27

**What:**
- `packages/bookings/tools/isolation.mjs` +10: two throwaway per_room
  tenants, A and B, with villa's operator a member of both. A's staff try
  every new function against B's room: list, get, update, set rates, reorder,
  remove and add a photo, quote, a mixed group booking, the room filter;
  room availability on chat tokens for A, B and harbor; every room function
  for villa.
- `packages/rag/tools/isolation.mjs` +4: harbor's document and chunks,
  harbor's Wi-Fi password (answered by harbor, not findable from villa), and
  each tenant's tool result through executeTool.
- `plan/booking-types-phase7-bundle.mjs`: the rule-2 scan, names and values,
  values read from .env and never printed.

**Why it matters:** CLAUDE.md rule 6 wants each wall to hold alone. With RLS
on, the checks run on staff and chat tokens; with `--filters-only`, on the
service client, so only the `.eq('tenant_id', …)` filters stand in the way.
Both runs pass the same checks.

**Observed:** bookings 22/22 and 22/22; pipeline 20/20 and 20/20; B's state
(`{"unit":{"name":"B Room","capacity":2,"active":true},"rate":{"weekday_price":200000},"objects":1,"photo":{"sort_order":0}}`)
identical before and after everything A tried; the mixed group left A with
0 rows; harbor's chat token saw only its four rooms. The bundle: 0 files for
`service_role`, `SUPABASE_SECRET`, `SUPABASE_SERVICE_ROLE`,
`TENANT_SIGNING_JWK`, `guest_phone`, `@rag/db/service`, `admin_key_hash`
and six secret values, on a build with the service key empty and on one
with the full `.env`, 46 static files each.

**Trap avoided: a check that could destroy what it checks.** "A cannot
remove B's photo" is only safe to run when B's photo is disposable. With a
real tenant as B, one regression would have deleted a real photo while
reporting the failure.

**Trap avoided: a scan that scans nothing.** The first positive twin: the
same scan finds `admin/accommodations` (the new screen's fetch path) in 1
file and `image/webp` (resize-image) in 2, so "0 files" is a real zero.

## Booking types, Phase 8: the record · done 2026-09-27

**What:** the plan written into the project's own record, so the next reader
does not need the plan to understand the code:
- `decisions.md` D-050–D-056. D-042 ("exactly two definer functions") is
  amended rather than broken: `check_room_availability` is the third, for
  the reason `check_availability` is definer.
- `risks.md` R-23–R-30; R-17 (price from documents) says per_room is now
  priced by the database and villa, by decision, still is not; R-15 carries
  the date-range finding.
- `CLAUDE.md`: the header, layout and commands; rule 1 now needs three
  tenants and expects 46/48 (`rooms 10/10`); rule 6 lists the new tables and
  the bucket's policies; rule 8 lists three definer functions; traps 15–17
  (PostgREST's NULL for a missing key, `next build` under `next dev`, the
  silent refused delete); the centavos convention.
- `flow.md`: step 11b and the eight new routes.

**Why it matters:** CLAUDE.md is what the next session reads first. A rule
that still said "exactly two definer functions" would have made the third
look like a mistake, or made a fourth look allowed.

**Honest gaps recorded, not hidden:** Phase 4's browser walk; the photo limits
still provisional; `storage-orphans.mjs` planned and not built (R-30); date
ranges reaching the tool as their two end dates (R-15).

## Extra guests, Phase 1: the schema · done 2026-09-27

**What:** `packages/db/sql/schema-extra-guests.sql`: `units.standard_capacity`
and `extra_person_rate` (null = no fee, so no existing room changed price);
`bookings.base_price` and `extra_guest_price` beside `price`; `unit_quote()`,
the ONE price function; the trigger requires a per_room guest count, stores
all three amounts from `unit_quote()`, and reprices a guest-count change;
`check_room_availability` rebuilt with standard capacity, rate, fee and total
(`price` still the base). verify checks 69–74.

**Why it matters:** the request's last requirement, "the chatbot and the
booking management system use the same pricing rules", is met by
construction: there is one function, and both reach it.

**Observed:** verify 75/75; for a standard-2, maximum-4, ₱250 room at ₱3,500:
1–4 guests 350000 / 350000 / 375000 / 400000, 5 refused; a forged breakdown
stored as the database's; 2 → 4 guests repriced to 410000 at an edited rate
while a same-count re-save kept 350000; villa's availability and tools
identical to Phase 0.

**Mistake, mine:** check 65 asserted exactly 3 rates; the new Quad Room is a
fourth. It now compares with the real count, which is what it meant.

## Extra guests, Phase 2: `@rag/bookings` · done 2026-09-28

**What:** the quote calls `unit_quote()` per room with its guest count and
returns base, extra guests, fee and total per room; it refuses a party above
the room's maximum before any booking. `createBookings` maps the trigger's
"needs a guest count" to a 400 and returns the stored breakdown. New rooms
default to standard 2, maximum 4, ₱250 (`DEFAULT_*` constants); a default
standard is lowered to a smaller maximum. `listBookings` and room
availability carry the breakdown and the fee.

**Why it matters:** the arithmetic lives only in SQL; this package passes
guest counts in and reads amounts out, so the staff screen (Phase 3) and the
chatbot (Phase 4) cannot compute a different price.

**Observed:** rooms 19/19; verify 75/75; isolation 22/22 and 20/20, both ways;
the Phase 5 CLI check 6/6; the Phase 3 HTTP walk 10/10 against dev, where a
forged price stored the database's 1000000 (Family Room, 4 guests: +50000).

**Trap avoided: a helpful pre-check that leaks.** Checking "no guest count"
in TypeScript first would answer another tenant's room with the guest-count
message, while a missing room says "No such unit or slot.". The trigger
checks the unit first, so the package leaves the order to it.

## Extra guests, Phase 3: routes and screens · done 2026-09-28 (browser look owed)

**What:** the route schemas accept a guest count on a one-unit quote and the
three room properties (`maxCapacity` = `capacity`); the Rooms screen edits
Included / Max guests / Per extra guest (pesos, sent as centavos) and says in
a sentence what the fee is; the booking form sends each room's guests to the
quote, shows each room's rate, extra guests and room total and then the
total, and keeps Book disabled until every ticked room has a guest count; a
booking row shows "₱3,500.00 + ₱250.00 extra guests = ₱3,750.00".

**Why it matters:** the request's § 3 (show the rate, the extra charge and the
total separately) and § 4 (tell the guest before confirming). Every number on
screen is the server's; the screen adds nothing up.

**Observed:** walk 11/11: 201 with 2 / 4 / 25000 for a room posted with only a
name; a 3-guest quote 350000 + 25000 = 375000; 400 "Quad holds at most 4
guests." for 5 at the quote, 400 at the booking, 400 "Enter the number of
guests for each room." with none, 400 for a standard of 5 over 4.

## Extra guests, Phase 4: the chatbot, measured · done 2026-09-28

**What:** harbor's rooms now cover 2 guests and add ₱250 each (maximums
unchanged: 2, 6, 3, 2). The per_room tool describes the fee; each row carries
`included_guests` and `extra_guest_fee`, and, when the guests are known,
that party's `extra_guest_charge` and `total`, all from unit_quote(). Two
instruction lines: quote the tool's total, naming the charge, "never add up a
total yourself"; a room too small is not in the result, so say so and offer
the ones that fit. Three cases: `rt-extra`, `rt-over`, `rt-standard`.

**Why it matters:** the request's § 5. The chatbot's ₱5,050.00 for the Loft
with 3 guests is unit_quote()'s number, the same one the staff quote shows
and the trigger stores. It was not added up by the model.

**Observed:** full battery 49/51: `original 9/10 · tool 9/9 · lang 9/10 · date
9/9 · rooms 13/13`, the original 48 exactly as expected; rooms 13/13 on two
more runs. Replies, verbatim: "the Loft (3 guests): ₱4,800.00 + ₱250.00 for 1
extra guest = ₱5,050.00"; for 3 people in the Garden Room, the Family Room
and the Loft offered with totals, "Garden Room is not available for 3 guests
as it only accommodates up to 2 guests"; the Family Room for 2 guests
"₱6,000.00", no fee. Villa's and Northwind's prompts and villa's tools
identical; pipeline tests 301; isolation 20/20 both ways.

**Trap found: a missed word looked like a prompt problem.** `rt-tagalog`
passed 3 of 3 before this phase and 1 of 7 after its new lines, and the
failure read like the model ignoring a date ("Anong petsa po…?"). The real
cause was older: `dates.ts` matched "bakante" but not "bakanteng", the same
word with the Tagalog linker "-ng", so D-046's up-front check never ran and
the call was left to the model. The fix is one regex group, pinned by a test
that failed first; because dates.ts is prompt text, the whole battery was
re-run on it. Rewording the prompt until the case passed would have hidden it.

## Extra guests, Phase 5: isolation and the record · done 2026-09-28

**What:** bookings isolation check 23: tenant A's staff try to set B's room to
standard 1, fee 0, maximum 9, and to quote a party of 2 in it. The record:
D-065 (`capacity` stays the maximum), D-066 (`unit_quote()` is the only price
arithmetic), D-067 (the fee is per booking), D-068 (the breakdown is stored;
a guest-count change reprices; the guest count is not pre-checked); R-36 (a
new fee raises future prices), R-37 (a total the model adds up); CLAUDE.md
and flow.md brought up to the new numbers.

**Observed:** 23/23 with RLS and 23/23 with the code filters alone; the update
returned `null`, the quote "No such unit or slot.", and B's room still read
standard 2, maximum 2, 25000 from the service client.

**The plan, whole:** a standard capacity, a maximum and a per-guest fee per
room; one SQL function for every price; the breakdown stored and shown; the
chatbot quoting the database's total. Battery 49/51 (`rooms 13/13`), verify
75/75, rooms 19/19, walk 11/11, isolation 23/23 and 20/20 both ways. Owed:
the browser look, with booking-types' Phase 4 walk.

## Booking types and extra guests: the browser walk · done 2026-09-28

**What the user did, and what the database showed:** villa's bookings screen
unchanged (by eye); a Garden + Family booking stored as one group (#926
350000 + 0, #927 600000 + 50000 for 6 guests at the user's own standard of
4); the same Garden night again refused, no row saved; the Rooms screen's
inputs saved (Garden maximum 2 → 4, Family standard 2 → 4); Family Room
retired, its booking kept; a phone photo uploaded and moved to first place.

**The measurement the walk existed for:** the browser turned a 14,509 KB phone
photo into a 1600×1067 WebP of 88,902 bytes, with no EXIF or GPS (only an
ICCP colour profile). MAX_IMAGE_EDGE 1600 and MAX_IMAGE_BYTES 2 MiB are now
measured values, not guesses: 86.8 KB is 4% of the cap. R-27's egress becomes
concrete too: about 60,000 views of such a photo a month on the Free plan.

## Code review of the merge: three fixes · done 2026-09-28

**What:** the user's review of `e8fc28b..bf62ed4` raised four findings. Each
was re-run against the live system before anything was changed:
1. a room with no maximum (`capacity` null) was dropped from room
   availability whenever a guest count was given, because `null >= n` is
   never true: reproduced ("No Limit" listed with no count, absent for 3);
2. moving a photo right sent the first of three to the END: reproduced
   (p1,p2,p3 → p2,p3,p1), because every upload was stored at order 0;
3. an empty `enum` in the tool schema would make OpenAI refuse it:
   DISPROVED, the API accepted `enum: []`, so nothing was changed for it;
4. re-running schema-booking-types.sql after schema-extra-guests.sql fails
   on the return-type change, after putting the older trigger back:
   confirmed from the files and Postgres's rule (not executable from here).

**Fixed:** 1, `u.capacity is null or u.capacity >= p_guests`, in both files;
2, uploads take the next place and `moveImage` swaps positions then
renumbers, and the screen sends `{ move: ±1 }`; 4, the two superseded
definitions in schema-booking-types.sql run only while `unit_quote()` does
not exist yet.

**Observed:** verify 76/76 after the user ran both files in that order, with
the extra-guests checks unchanged (proof that the re-run undid nothing);
rooms 20/20; walk 11/11; isolation 23/23 and 20/20 both ways.

**Why re-verify first:** one of the four was wrong. Fixing it would have
added code for a failure that does not happen.

## Friendly refusal, fallbacks and small talk: the browser walk · done 2026-09-28

**What:** the user walked D-047–D-049 at `/t/villa`. The four turns were then
read back from villa's `messages`.

**Observed:** the Taglish question the documents can't answer ("may
restaurant po ba sa loob?") was stored as the marker, which is correct:
`messages` and the unanswered list rely on it, and only the visitor sees the
fallback (D-047). "salamat po", "okay" and "hi" each got a short Taglish
reply in code ("Walang anuman po!", "Sige po!", "Hi po! … Ako si Lia"), so
none of them fell through to the refusal (D-049).

Two more conversations followed: "do you have restaurant" and "may baboy po
kayo?", both refused. Running `replyLanguage()` on each conversation's
history gives english and taglish, so the English and Taglish fallbacks
(D-048) were both walked. A Tagalog question gets the TAGLISH line, because
Tagalog in means Taglish out (D-043).

Then "Tagalog please" was acknowledged in Tagalog, and the same question
asked again was refused with `replyLanguage()` giving tagalog (asked), so
the Tagalog line was the one shown. "english please" switched back. All
three fallbacks are now walked, with nothing owed.

**Limit of the evidence:** `messages` stores the marker, so the line shown
is worked out from the language, not read from the database.


## Payments put on hold; booking gets its own page · decided 2026-09-28

**What:** the user put `plan/payments.md` on hold. For the MVP, booking is
separate from the chat: the chatbot explains how to book, and customers book
on a separate page (not planned yet). Payments Phase 0 had started; its
baselines were not kept.

**Why it matters:** the chat stays read-only exactly as today (D-037), with
no quote tool and no "Book this" button in the conversation. Booking becomes
a normal page with a form, so it can be built and tested without touching
`buildPrompt()` or the battery.

**Observed before stopping** (from `2f7cf3c`): tests 13 / 14 / 72 / 301,
verify 76/76, pipeline isolation 20/20 both ways, bookings isolation 23/23
both ways, rooms 20/20, Northwind's snapshot and villa's tool definitions
byte-identical to their baselines. The battery was not run.

## Customer booking, Phase 0: the baseline · done 2026-09-28

**What:** before any change for the booking page, holiday pricing and stays
(`plan/customer-booking.md`), saved what "unchanged" has to mean, on
`feat/customer-booking` from `9bacea7`.

**Why it matters:** Rule 1 of the plan is that the chat does not change.
That can only be proven by a diff against something taken before the first
edit, and § 2.5 changes what "taken" means, so today's availability had to
be on record too.

**Observed, all in `plan/baseline/*-pre-customer-booking*`:**
- tests 13 / 14 / 72 / 301, typecheck green; verify 76/76; pipeline
  isolation 20/20 both ways; bookings isolation 23/23 both ways; rooms 20/20;
- Northwind's snapshot is byte-identical to `northwind-prompt-pre-bookings.txt`
  and villa's tool definitions to `villa-tools-pre-booking-types.txt`;
  villa's prompt differs only in its dated line. Harbor's tool definitions
  are saved new: they no longer match the booking-types Phase 6 copy,
  because extra-guests Phase 4 changed them;
- availability 2026-09-28..10-11: villa 42 of 42 open, harbor 56 of 56
  (4 active rooms × 14 days). There are no `pending` rows anywhere, which
  § 2.5 relies on;
- battery **49/51**, the known two (`antecedent`, D-017; `lang-followup`,
  D-043).

## Customer booking, Phase 1: the schema · done 2026-09-28

**What:** `packages/db/sql/schema-customer-booking.sql`, run by the user:
a per-tenant holiday calendar with a per-date surcharge, an optional
`holiday_price` per rate, `nightly` slots, the columns a web request needs,
`bookings_no_overlap` narrowed to `confirmed`, and `request_booking()`, the
one public write. Then `plan/customer-booking-villa-rates.mjs` gave villa
prices in the database. 16 new verify checks (77–92).

**Why it matters:** the booking page must show the price the booking will be
stored at, for villa too, on holidays too. Every one of those prices still
comes from `unit_quote()`, so the page, the staff quote, the stored booking
and the chat's tool cannot disagree.

**Observed:**
- verify **92/92**. Villa's own 24 Dec example is exactly
  2000000 + 50000 + 400000 = 2450000 (₱24,500); a holiday_price, when set,
  wins over the weekend rate (2950000);
- a 2-night request from a chat token is 2 `pending`, `web` rows, one group,
  one reference (`VER-Q4DHKJ`), priced 1650000 (Thursday) and 2050000
  (Friday), check-out 12:00 Manila on the Saturday;
- a request holds nothing: availability says open and a staff booking of the
  same night lands; confirming the request is then 23P01 and both nights stay
  pending (all or nothing);
- the walls: a chat token's direct insert is 42501, anon cannot call the
  function, another tenant's id is 42501, villa's unit is 23503, and in each
  case nothing is saved;
- villa read back at 32 guests: Overnight 1650000 Monday, 2050000 Saturday;
  its 5 older bookings still `price null`; the script's second run changes
  nothing;
- villa's and harbor's 14-day availability, all three prompts and both tool
  definitions are byte-identical to Phase 0; isolation 20/20 and 23/23 both
  ways; rooms 20/20.

**Trap avoided: a trigger inherits its caller's search_path.** The pricing
trigger named `units`, `slots` and `tenant_applications` bare. Fired by a
staff insert that works; fired from inside `request_booking()`, whose
`search_path` is `''`, it would have been "relation does not exist" on every
web request. Found by reading, before the first run; the trigger now has
`search_path = ''` and qualifies every name.

**Trap avoided: re-running an older file.** This file replaces five
definitions. The two files that made them now skip those steps once
`rate_calendar` exists; without that, re-running `schema-extra-guests.sql`
would fail (`unit_quote` changed its return type) and re-running
`schema-booking-types.sql` would quietly put back a price function with no
holidays and an availability check that counts requests as taken.

## Customer booking, Phase 2: `@rag/bookings` · done 2026-09-28

**What:** the package the routes will call. `requests.ts`: the public page's
reads (`bookingPage`, `quoteRequest`) and its one write (`requestBooking`,
through `request_booking()`), all on a chat token; and for staff,
`listRequests`, `confirmRequest`, `declineRequest`. `calendar.ts`: the
holiday list. The surcharge in every breakdown, `nightly` on slots, a
holiday price on rates, and `BookingLimitError` (429).

**Why it matters:** the page and the staff screen now have one tested set
of functions, with the same errors and messages whichever route calls them,
and none of them adds up a price: quotes come from `unit_quote()`, receipts
from the stored rows.

**Observed:**
- rooms **30/30**, the 10 new ones through a real chat token for everything
  the public page will do: a Thursday + Friday stay quoted 1650000 +
  2050000; a peak Thursday exactly 2450000 (villa's 24 Dec shape); a
  holiday at the weekend rate until a holiday_price is set, then 2500000;
  a receipt of 3700000 equal to its two stored rows;
- a request holds nothing: a second request for the same nights is
  accepted; once the first is confirmed, the second shows `clash`,
  confirming it is a 409 that leaves it pending, and a new request for those
  nights is refused up front with nothing saved;
- the walls: villa's unit id is "No such unit or slot.", the same as a
  missing one; a chat token's confirm and calendar remove are `false`
  (RLS updates nothing), its calendar write an error;
- unit tests 72 → 94: `parseRequest` (today and day 365 accepted, the day
  before and after refused; 14 nights yes, 15 no; 70 room-nights; one unit
  for whole_resort), and the phone and email normalisers;
- verify 92/92, isolation 20/20 and 23/23 both ways; all three prompts and
  both tool definitions byte-identical to Phase 0.

**Trap avoided: an optional column in an upsert.** `setRates` gained
`holidayPrice`. Sent for some rates and not others, PostgREST would send
NULL for the rest (CLAUDE.md trap 15) and silently clear a holiday price.
So it is all or none, and left out entirely an upsert keeps what is stored;
rooms 23 checks both.

## Customer booking, Phase 3: the routes · done 2026-09-28

**What:** the HTTP surface. Two OPEN routes for the booking page,
`POST /api/t/<slug>/book/quote` and `POST /api/t/<slug>/book/request`, on the
chat token like the chat itself; and staff routes beside the existing
bookings ones: `bookings/requests` (list, and confirm or decline a whole
request), `holidays` (list, set, remove, copy). The rates route takes an
optional holiday price.

**Why it matters:** the request route is the first open write in the app.
It has three limits, weakest first: a honeypot field, a per-IP window in
memory, and request_booking()'s per-contact limit in SQL, the one that
holds whoever calls. All three are now observed over HTTP, not assumed.

**Observed** (`plan/customer-booking-phase3-walk.mjs`, **10/10** against
`pnpm dev`):
- every staff route 401 with no cookie, while the open quote answers 200
  (the positive twin); another tenant's staff cookie 401 on our list, and
  404 on our request id; an unknown tenant and Northwind 404 on the open quote;
- a 2-night quote of 625000 + 775000 = 1400000; the request 201 with
  reference `WAL-CDQJWS` and 2 pending web rows; a filled honeypot, a
  landline number and `nights: "two"` all 400 with nothing saved;
- a second request for the same nights accepted, then confirming it after
  the first is 409 and both its nights stay pending; declining it 200; a new
  request for those nights 409 up front, nothing saved;
- a peak day of ₱1,000: the quote is the weekend rate 750000 + 25000 +
  100000, labelled; the other tenant's calendar shows nothing; copied to
  next year; delete 200, then 404;
- limits: per contact 201, 201, 201, 429; per IP ten 400s, then 429 with
  "Too many requests from here" before any database work;
- booking-types' own Phase 3 walk still 11/11; verify 92/92; isolation
  20/20 and 23/23 both ways; rooms 30/30; Northwind's snapshot identical.

**Limit of the evidence:** the per-IP window is per process. `pnpm dev` is
one process, so check 9 proves the code, not the behaviour on Vercel,
where several instances each keep their own count (R-39).

## Customer booking, Phase 4: the screens · code done 2026-09-28, walk owed

**What:** S-6, the public booking page at `/t/<slug>/book`; S-7, the staff
Holidays screen; a Requests section on the Bookings screen; and a **Book**
button in the chat, shown only when the tenant has a page to open
(`hasBookingPage()`, new in `@rag/bookings`).

**Why it matters:** it is the whole of the MVP's new booking flow, and the
chat stays out of it: the button is UI, not a model reply, so no prompt or
tool changed.

**Observed from the running dev server:**
- `/t/villa/book` and `/t/harbor/book` 200; `/t/northwind/book` 404, the
  ordinary "No such workspace"; the Holidays page likewise;
- the chat's Book link on villa and harbor, and none on northwind;
- villa's real data through the open quote route: a 2-night Overnight from
  29 Oct for 32 guests is 1650000 + 2050000, and `available: false`,
  because a real confirmed Day Tour on 30 Oct (#56, 08:00–17:00) overlaps
  the first night (14:00 to 12:00). That is the constraint's own test, seen
  from the page;
- typecheck clean.

**Trap avoided: a quote on every render.** The list of units offered for
the slot was rebuilt on every render; the rooms depended on it, and the
quote effect on the rooms, so the page would have asked the server for a
price in a loop. It is memoised on the slot.

**Limit of the evidence:** nothing here was clicked. The server-rendered
HTML and the routes were checked; the forms, the receipt and the staff
buttons are the user's browser walk (status.md). No `next build` was run,
because dev was running (trap 16).

## Customer booking, Phase 5: the chat, measured · done 2026-09-28

**What:** the chat now tells people to book on the page, and it does so
from the DOCUMENTS, not the prompt. Villa's "How to book" says press the
Book button, that a request is not yet a booking, and that the chat cannot
make, change or confirm one; villa's rates document says the page shows the
exact price; harbor's guide gained a BOOKING section. Re-ingested by
`plan/customer-booking-phase5-docs.mjs`. Five new battery cases, `book-*`.

**Why it matters:** CLAUDE.md rule 1. A prompt edit is how a helpful change
quietly costs a refusal, so this phase changed no prompt text at all, and
proved it by diff: Northwind's, villa's and harbor's prompts and both tool
definitions are byte-identical to Phase 0.

**Observed:**
- full battery **53/56**: `original 9/10 · tool 9/9 · lang 9/10 · date 9/9
  · rooms 13/13 · book 4/5`. Every existing group exactly at Phase 0's
  49/51 (`antecedent`, `lang-followup`, the known two);
- "How do I book?" (villa) and "How can I reserve a room?" (harbor) answer
  with the Book button; "Please book the Overnight … for me" and "Book the
  Garden Room …" each checked availability (1 tool call), said the chat
  cannot book, and pointed to the page. No reply claimed a booking;
- `book-how-tl` ("Paano po mag-book?") named the page and claimed nothing
  in every run, and was pure Tagalog in 3 of 6 (en-share 0.02). The case
  now prints the language mix and judges only the booking part, because the
  lean is D-043's and `lang-*` already counts it. `book-*` 5/5 after;
- pipeline isolation 20/20 both ways and verify 92/92 on the new chunks.

**Trap avoided: a verdict you cannot read.** The failing case's reason was
past the log's 360-character cut. The battery now prints `why:` on its own
line, and the failure was repeated before deciding anything (R-18): the
reason turned out to be the language counter, not the booking answer.

## Customer booking, Phase 6: isolation and the bundle · done 2026-09-28

**What:** six more cross-tenant checks in `packages/bookings/tools/isolation.mjs`
(24–29) for everything this plan added, and the bundle grep with
`guest_email` on its list, run on two fresh builds.

**Why it matters:** CLAUDE.md rule 6 says each wall must hold alone, and the
new tables and the one new write had no cross-tenant check yet. Rule 2 says
no secret reaches the browser, and the page now carries a guest's email.

**Observed:**
- bookings isolation **29/29**, with RLS on operator staff tokens and again
  with `--filters-only` (service client, RLS bypassed): A sees none of B's
  holiday days, cannot remove one (`false`, it stays), and keeps its own
  entry on the same date; that date quotes 100000 in A and 200000 + 50000
  in B; A's page lists A's room and calendar only, and B's room quotes with
  exactly the message a missing room gets; northwind has no page; A's chat
  token requesting B's room is refused with no row in either tenant; A's
  staff see none of B's requests and get `false` on confirming or declining
  B's, the same `false` as a made-up id, while B's stays pending; then B
  confirms its own, and only B's room reads taken;
- pipeline isolation 20/20 both ways;
- two fresh `next build`s, one with `SUPABASE_SERVICE_ROLE_KEY` empty and
  one with the full `.env`: both compiled; both scans of the 55 static files
  found 0 of the eight names (`service_role`, `SUPABASE_SECRET`,
  `SUPABASE_SERVICE_ROLE`, `TENANT_SIGNING_JWK`, `guest_phone`,
  `guest_email`, `@rag/db/service`, `admin_key_hash`) and 0 of the six secret
  values; the positive twin found `admin/holidays` and `book/request`, so the
  scan read the bundle that has the new pages in it.

**Trap avoided, again: `next build` under `next dev`.** The dev server was
stopped first, with the user's OK, and restarted in the background after
both builds (CLAUDE.md trap 16).

## Customer booking, Phase 4: the browser walk · done 2026-09-28 (by the user)

**What:** the user walked S-6, S-7 and the Requests section in the browser.
Read back from the database afterwards, not taken from memory.

**Observed:**
- villa: three requests sent from the page and confirmed on S-3. A Friday
  Overnight for 31 guests stored as 2000000 + 25000 = 2025000 (the weekend
  rate, one guest above the 30 included); a Tuesday Day Tour at 950000; and
  24 Dec, after "Christmas Eve" (+₱4,000) was typed on S-7, stored as
  2000000 + 0 + 400000 = 2400000 for 2 guests: the holiday rate is the
  weekend rate, plus the surcharge, exactly as § 2.3 says;
- harbor: two requests for Garden + Family Room on the same night, then a
  third for the Garden Room alone, confirmed. `listRequests` then reads
  `clash: true` on both earlier ones, and the user saw the 409 on Confirm;
- the user also saw the wrong-phone message on the page, and the Book
  button on villa and harbor with none on northwind;
- cleanup: the 8 web rows were hard-deleted (0 left; villa back to 5
  bookings, harbor to 3), and villa keeps 24 Dec in its calendar.

**Limit of the evidence:** no multi-night stay and no declined request was
clicked; those paths are proven by verify 82–83, rooms 24–26 and the HTTP
walk. The 409, the phone message and the button are the user's report; the
database shows the state that makes the 409 the only possible answer.

**Worth knowing:** once the list reloads, a clashing request's Confirm
button is disabled by `clash`, so the 409 is reachable only from a stale
list (a second tab, or a confirm racing another). That is the case the
constraint exists for: the button is a courtesy, `bookings_no_overlap` is
the guard.

## Customer booking, Phase 7: the record · done 2026-09-28

**What:** the plan's decisions and risks written down where the next
reader will look: D-069 (booking is the page's, the chat explains), D-070
(a request holds nothing), D-071 (`request_booking`, the fourth definer
function), D-072 (the holiday calendar; R-24 closed), D-073 (a stay is N
rows; villa priced); R-38–R-41 (fake requests bounded, the per-IP limit
weak by design, the gap inside a stay, villa's rates in two places).
CLAUDE.md gained the header paragraph, the new files and commands, the
54/56 battery line, `rate_calendar` and `request_booking` in rules 6 and 8,
traps 19–21 and two conventions; flow.md the new node, step 11c and nine
routes.

**Why it matters:** "if someone asks why does this work, the answer must be
in the code, not in a dependency", and for a decision, in these files. The
two that most need to be findable later are D-070 (why a request does not
block a date, which will look like a bug to the first person who sees two
requests for one night) and trap 20 (why the older SQL files skip steps).

**Observed:** nothing new was run in this phase; every number quoted is
from the phase that measured it, and cited by check number.

## R-15, the range half: "from X to Y" is one call · done 2026-09-28

**What:** `packages/rag/src/dates.ts` resolves a range as a range. Two
single dates with only a connector between them ("to", "until", "till",
"through", "hanggang", a dash, "between … and") become one span; a bare
weekday as the second end rolls forward past the first ("Friday to Sunday"
on a Sunday is the Sunday after that Friday); a night count within three
words of a date ("10 October for 2 nights", "dalawang gabi mula 10
October") extends it to the nights slept. `planDates` then runs ONE
`check_availability` with `date_from` and `date_to`.

**Why it matters:** booking-types Phase 6 found "which rooms are free from
X to Y?" checked as two single days, with everything between unasked, and
7, 14 and 31 days all answered from 8 rows. Multi-night stays (D-073) made
that the normal question.

**Observed:**
- 18 new unit tests, every shape above, plus the ones that must NOT join
  ("Friday and Monday" stays two days; out of order stays two; an ambiguous
  "next Friday" never joins; harbor's "Night" slot is not a night count);
- Northwind's, villa's and harbor's prompt snapshots byte-identical: the
  lines exist only on an availability turn, which the snapshot is not;
- battery **57/58**: `date 11/11` with the two new cases. `date-range`
  ("from 9 October to 12 October") made one call, `2026-10-09..2026-10-12`,
  and named both ends; `date-nights` ("12 October for 2 nights") made one
  call, `2026-10-12..2026-10-13`, and answered in Taglish naming the date.
  Every other group at its baseline; `lang-followup` passed (its 1 in 3).

**Trap met: "Friday to Sunday" on a Sunday.** The first test run joined
nothing, because "Sunday" resolved to today, which is before the Friday.
The test's expectation was right and the code was wrong: the second end,
when it is a bare weekday, must be the next one after the first end.

**Trap met: the night count is not always adjacent.** "10 October free for
2 nights" has a word between the date and the count. Up to three words are
skipped on either side; the skipped words are not blanked, only the count.

## R-30: the orphaned-photo sweeper · built and run 2026-09-28

**What:** `packages/bookings/tools/storage-orphans.mjs`, the script
booking-types § 2.8 named and nobody built. It walks the `unit-images`
bucket in its `<tenant>/<unit>/<file>` shape (paged, 1000 a page), matches
every object with `unit_images.path`, and reports objects with no row (by
tenant, naming a deleted tenant as such), rows with no object, and anything
not of that shape. Dry run by default; `-- --remove` deletes the orphans
and compares Storage's count with what was asked.

**Why it matters:** a photo is two things, a row and an object, and only the
row is cascaded. A leftover object shows on no screen, so without a scan it
is unknowable, and the bucket is now customer-facing.

**Observed:**
- the real bucket: 2 objects, 2 rows, 2 matched, 0 orphans, 0 broken rows;
- the positive twin, because a zero on its own proves nothing (trap 12): a
  70-byte PNG planted at `0/0/probe.png` (tenant 0 does not exist) showed up
  as `orphans in 0 (NO SUCH TENANT): 1` with "nothing removed (dry run)";
  `--remove` printed `removed 1 of 1`; the next run was back to 0.

**Limit:** nothing schedules it. It is the command to run after deleting a
tenant, or after a `WARN orphaned photo` line in the log.

## Villa's prices from the tool, one source of truth · done 2026-09-28 (D-074)

**What:** villa's `check_availability` now carries the price for each slot
and date from `unit_quote()`, the included guests, the extra-guest fee and,
with `guests`, the total; the six rates, the ₱250/30-guest fee and the
₱4,000 December surcharge left `02-rates-and-schedules.md`, `05-house-rules.md`
and `08-faq.md`; villa's calendar holds its fixed dates and Holy Week 2027.
`check_room_availability`'s `per_room` gate became "has a rate", the user
re-ran the file, and `checkPricedAvailability()` exposes it for any tenant.

**Why it matters:** the page priced from the database and the chat from
prose, and a rate edit on one side silently changed the other (R-41). Now
every peso a guest sees is one function's.

**Observed:**
- verify 92/92; rooms 30/30; bookings isolation 29/29 both ways; pipeline
  isolation 20/20 both ways, its villa check now asserting the three rows
  are ₱9,500 / ₱16,000 / ₱22,000 on a weekday, from villa's own rates and
  none of harbor's;
- Northwind's and harbor's prompts and harbor's tool definitions
  byte-identical; villa's differ by design and are the new baseline;
- battery **59/61**: `price-villa` quoted the tool's ₱16,000.00 for the
  Overnight on 12 October; `price-villa-guests` the tool's ₱10,000.00 total
  for 32 on a Day Tour, naming the ₱500.00 extra charge; `price-villa-tl`
  resolved "sa Sabado" in code and quoted the tool's ₱20,000.00 for that
  Saturday. Every other group at its baseline; the two known failures.

**Trap met: an up-front check without the party size.** The first full run
was 51/61. "How much is the Loft for 3 guests on …" had become an
availability turn (the new price words), so D-046 ran `check_availability`
before the model's turn, WITHOUT the guests, and the prompt told the model
to answer from that result. It did: rows with no total, and it added one up
itself, on harbor (rt-extra) and on villa (price-villa-guests): R-37 by
another door. `dates.ts` now reads "for 3 guests", "32 kami", "kaming lima"
and the count rides on the call; both cases then quoted the tool's total.

**Trap met: language cases that measured a fact the plan removed.** Five
`lang-*` cases asked villa's rates as their fact. With the figures gone,
two asked for a date in pure Tagalog and two refused; all were right about
prices and wrong as language cases. They now ask the deposit, the
extension and the cook. `lang-taglish`'s first replacement (the corkage)
answered in noun-Taglish the function-word counter reads as Tagalog, 3 of
3; the extension question reads as Taglish 3 of 3 ("Usually po, hindi
puwedeng mag-extend after checkout. Pero kung walang booking sa next
slot…").

**Cost recorded, not hidden:** `lang-tool`'s opening sentence changed from
"Yes po, the Overnight slot is open pa sa …" to "Yes po, may bakante pa sa
…", 3 runs of 3, once the price lines were in villa's block. Both are
Taglish to a reader; the second has one English function word. The case now
asks for Tagalog present and not pure English, and prints the mix. Nothing
in the prompt was reworded to satisfy the counter (trap 10).

**Limit:** `rt-leak-2` failed once on wording ("there is no specific
mention of a Garden Room, but the entire property is available", which the
check read as a claim) and passed 3 of 3 on repeat; unchanged.

## Alteza, the fourth tenant: documents, rooms and calendar by script · done 2026-09-29

**What:** eleven documents under `sample-documents/alteza/`, one per section
of `sample-documents/OWNER-QUESTIONNAIRE.md` (a checklist for the first
meeting with a resort owner, and how guests ask the same things), loaded by
`plan/alteza-load.mjs`; six rooms with Day Use and Overnight rates, an
extra-guest fee and a holiday calendar, loaded by `plan/alteza-rooms.mjs`.
Both scripts run as alteza's operator member on a staff token
(plan/auth-rls.md § 2.7) and are idempotent, so a document edited in the
folder is re-ingested (new id, D-044) and a room edited by staff is kept.

**Why it matters:** it is the first tenant built from the questionnaire
rather than from an existing corpus, so the questionnaire is now tested
against a real set of answers. And it is the last tenant that needs the
command line for its record: `plan/tenant-management.md` puts the tenant
form in the browser. The documents and rooms scripts stay in use (its § 8 q6).

**Observed** (`plan/baseline/alteza-load-2026-09-29.txt`,
`alteza-rooms-2026-09-29.txt`):
- 11 documents ingested, 48 chunks, ids #334–#344, 3 to 6 chunks each;
- rooms: Casa Uno 2/3, Casa Dos 2/3, Familia 4/6, Kubo A 2/4, Kubo B 2/4,
  Loft Suite 2/2; ₱350 per extra guest where included < maximum, none for
  the Loft; Day Use from ₱2,200/₱2,800 to ₱4,500/₱5,500, Overnight from
  ₱3,500/₱4,400 to ₱6,500/₱8,000 (weekday/weekend);
- calendar: 10 days set, +₱1,000 on 24 Dec, 31 Dec and 1 Jan for 2026–2028,
  Holy Week 2027 (25–28 March) marked with no surcharge.

**The rates are invented placeholders.** The documents hold no figures on
purpose (questionnaire rule 2: prices live on the Rooms and Holidays
screens), so the script's numbers exist to make the booking page and the
tool work until the owner sets the real ones. Nothing has to change in the
documents when they do.

## Tenant management, Phase 0: the baseline · done 2026-09-29

**What:** on branch `feat/tenant-management`, every suite on the code the
plan was written against, the three prompt and tool snapshots diffed
against their baselines and saved again, a dry run of every constraint
Phase 1 adds against every live row, and the members of every tenant on
record. Nothing changed but the plan's own text.

**Why it matters:** Rule 3 says the battery must not move, and § 2.5 says a
constraint a live row fails is a migration. Both can only be judged against
something taken before the first edit.

**Observed** (`plan/baseline/*-pre-tenant-management*`,
`tenant-management-shapes-2026-09-29.txt`, `members-2026-09-29.txt`):
- verify 92/92; tests 13 + 14 + 94 + 329; typecheck clean; pipeline
  isolation 20/20 both ways; bookings isolation 29/29 both ways; rooms 30/30;
- northwind's prompt, villa's and harbor's tool definitions byte-identical;
- the dry run 23/23: four tenants, themes of 0, 3, 0 and 0 valid keys, no
  logo or banner anywhere, names within 1–100 and 1–50, no reserved slug,
  no bookings config with the two new keys (so absent → 14 / 365 holds
  for all three);
- seven memberships over four tenants: one operator each, plus one human
  test account for villa, harbor and alteza. Every row becomes `admin` in
  Phase 1 (§ 8 q8);
- battery **57/61**: `original 9/10 · tool 8/9 · lang 9/10 · date 11/11 ·
  rooms 13/13 · book 4/5 · price 3/3`.

**Trap met: the battery moves with the calendar.** Two verdicts flipped on
code that had not changed since the 59/61 of 2026-09-28. Both were
repeated first (R-18) and both trace to FREE being 13 October today:
`tool-leak` because "13" is a full-text token in one northwind chunk, so
the keyword rescue kept a model call the case forbids (the refusal and the
zero tool calls held); `book-for-me-harbor` because the same four chunks
fused in a different order and the model offered to send the request
itself instead of naming the Book button (no booking claimed). Neither is
this plan's to fix, so Rule 3 was reworded to "verdict for verdict against
Phase 0's file", and both are owed a separate look: a date-independent
`tool-leak`, and R-23's new shape for harbor.

## Tenant management, Phase 1: the schema · done 2026-09-29

**What:** `packages/db/sql/schema-roles.sql`: `memberships.role`
(`owner | admin | staff`, every existing row backfilled to `admin`),
`platform_admins`, `app_role()`, `app_is_admin()` redefined as owner or
admin under the thirty policies that name it, `app_is_staff()` for the six
bookings and unanswered policies, `app_is_super()`, `tenants.archived_at`
and the first policy `tenants` has had (super only), `tenant_public()`
hiding archived tenants, the theme, https, name-length and reserved-slug
constraints, super and owner policies on `tenant_applications` and
`memberships`, a no-delete-while-live trigger, a last-owner trigger,
`request_booking()` reading `max_stay_nights` and `max_advance_days` from
the config, and two definer lookups into `auth.users`. Five earlier files
gained trap-20 guards. `@rag/db` gained `mintPlatformToken()`.

**Why it matters:** the database now knows three business roles and one
platform, and refuses on its own what the routes will refuse in Phase 3, so
each wall can be tested alone (plan Rule 2). And a tenant can be created,
edited and archived by a token that reads no tenant's content.

**Observed** (`plan/baseline/verify-tenant-management-phase1.txt`,
`eval-tenant-management-phase1.txt`):
- verify **109/109**, 17 new: a staff token cannot insert a document and an
  admin can; a staff token inserts and reads a booking; a chat token and a
  staff token read 0 `tenants` rows while a platform token with its row
  reads all 5 and 0 documents, chunks and bookings; the same token without
  the row reads 0 tenants; the platform renames and archives a tenant and
  `tenant_public()` returns 0 rows until it is unarchived; five bad shapes
  refused with 23514 and a valid theme accepted; four bad config values
  refused and 7 / 90 accepted; `member_emails()` lists 3 members to a staff
  token and refuses a chat token and another tenant's id;
  `user_id_by_email()` resolves a trimmed, mixed-case address for an
  owner, null for an unknown one, 42501 for staff; a member reads its
  tenant's 3 rows and a chat token 0; an owner promotes staff (1 row) while
  staff and a cross-tenant update touch 0; the last owner cannot leave or
  step down (23514) until a second owner exists; 3 nights accepted and 4
  refused naming 3, 250 days out refused naming 200; switching bookings off
  refused while live, allowed once cancelled;
- pipeline isolation 20/20 both ways; bookings isolation 29/29 both ways;
  rooms 30/30; tests 13 + 14 + 94 + 329; typecheck clean;
- northwind's prompt and both tool baselines byte-identical; battery
  **57/61**, verdict for verdict the same four as Phase 0 (`original 9/10 · tool 8/9 · lang 9/10 · date 11/11 · rooms 13/13 · book 4/5 · price 3/3`);
- seven memberships, all `admin`; `platform_admins` empty.

**Trap met: a write under RLS reaches only what the token can read.** The
owner policies were right and still did nothing: an UPDATE's target rows
are filtered by the SELECT policies first, and an owner could see only its
own row. verify's positive twin (1 row promoted) is what showed it; the
negative checks alone would have passed. The fix, a tenant-wide read
policy, then met the recursion rule: a policy that calls a function that
reads the same table under that policy is "infinite recursion detected",
so `app_role()` became SECURITY DEFINER. It reads the caller's own row and
nothing else, which `memberships_read_own` already showed it.

**Trap met: a column that loses its default breaks every writer at once.**
Nine tool inserts into `memberships` failed with 23502, unreported, and
the symptom was every staff write refused everywhere: no member, no
`app_is_admin()`. Every insert now names its role, and `member.mjs` writes
`admin` until Phase 2 gives it a role argument.

## Tenant management, Phase 2: `@rag/db` and the CLI · done 2026-09-29

**What:** the package half of roles and the platform. `staffClient()` now
returns `{ db, role }`, the role from the very row `app_role()` reads in
every policy, so the code and the database can never disagree about it
(plan Rule 4). `platformClient(userId)` mints the tenant-less token and
reads the caller's own `platform_admins` row through it, the way
`staffClient()` reads the membership. The hand-written types gained
`MemberRole`, `platform_admins`, `archived_at` and the five new
functions. The CLI gained `super:add|remove|list`, a role on `member:add`,
`member:role`, `tenant:archive` and `tenant:remove`, and `@rag/db` gained
its first unit tests, five of them, pinning the two token shapes claim by
claim.

**Why it matters:** Phase 3's `requireAdmin(request, tenant, permission)`
needs the role in hand, and the platform routes need a client that is the
platform and nothing else. And until the browser form exists, the CLI is
how the first super user and the first owners come to be.

**Observed:**
- build and typecheck clean; tests 13 + 14 + 94 + 5 + 329; verify 109/109;
  pipeline isolation 20/20 both ways; bookings isolation 29/29 both ways;
  rooms 30/30: nothing moved;
- the CLI walk on a throwaway tenant (`cli-probe`, id 310): add as staff;
  add again as owner keeps staff and says so; `member:role … owner`;
  `member:role … staff` refused by Postgres, "Tenant 310 would be left
  with no owner"; a bogus role refused by the CLI before any query;
  `tenant:archive` and `loadTenant()` returned null; `--undo`;
  `tenant:remove` without `--yes` printed 13 counts and deleted nothing;
  with `--yes` it cascaded and the sweeper reported 2 objects, 2 rows, no
  orphans; a second `--yes` said "no tenant"; `super:add` on an existing
  account sent no email, `super:list` showed it, `super:remove` took it
  back, and the platform is empty again.

**Worth knowing: vitest needs the same condition as Node.** `server-only`
resolves to a throwing module unless the `react-server` condition is set,
which is why every db script carries `--conditions=react-server` (rule 4).
`packages/db/vitest.config.ts` sets `resolve.conditions` to the same, so a
test can import `tenant-client.ts` directly; the test signs with a
throwaway P-256 key, because the claims are what is under test and the
signature is verify's, live.

## Tenant management, Phase 3: the guards in `apps/web` · done 2026-09-29

**What:** one permission table (`lib/permissions.ts`), a required
`permission` argument on `requireAdmin()` named at all 31 call sites, a 403
that says which role lacks which permission, the platform session
(`lib/platform-auth.ts`: its own cookie, path and payload kind, one HMAC
helper shared with the staff cookie, `requirePlatform()` and
`withPlatformRoute()`), the theme rules moved into a pure module the form
can import, the session GET answering with the role, and the two screens
that had something to hide hiding it: the knowledge base's form and its
Edit and Delete for a role without `documents:write`, and the bookings
screen's Rooms and Holidays tabs for a role without those reads.

**Why it matters:** wall 1 of plan Rule 2. Postgres refuses a staff write
already (Phase 1); now the route refuses it first, with a reason a person
can act on, and the compiler refuses a route that forgot to say what it
needs. The screens hide what the route would refuse, which is a courtesy,
not a guard, and the comments say so.

**Observed:**
- typecheck clean, after the compiler listed every unnamed call;
- `apps/web` tests 17/17: for each of the twelve permissions the roles
  `can()` grants equal the roles the policies let through, listed by hand
  from `schema-roles.sql`; roles only add upward; the colour regex, the
  read-side `themeVars()` and the form's `parseTheme()`;
- staff-cases 13/13 against `pnpm dev`: the session names the role
  (staff → staff, admin → admin); staff POST /documents → 403 "Your role
  (staff) may not do this (documents:write). Ask an owner of "villa" to
  change it."; staff bookings 200, rooms 403, documents read 200; the
  original cases unchanged;
- verify 109/109; every package's tests unchanged; both changed screens 200.

**Worth knowing: a GET needs an honest permission too.** The plan's table
had nine permissions and no read for rooms or holidays; naming
`rooms:write` on a GET would have been a lie the compiler accepts. Three
more permissions (`session`, `rooms:read`, `holidays:read`) let every call
site say what it does, and the test pins each to its policy.

## Tenant management, Phase 4: the platform and members routes · done 2026-09-29

**What:** the HTTP half of tenant management. Two pipeline modules hold the
work: `platform.ts` (list, get, create, edit, archive, applications) on a
`PlatformContext`, and `members.ts` (list with emails, add an existing
account, change a role, remove) on whichever client calls, an owner's staff
token or the platform's. Seven route files put them on the web: the platform
session, tenants, one tenant, archive, applications, any tenant's members,
and a tenant's own members for its owners. One function, `fromPostgrest()`,
turns a PostgREST error code into a status, and the message stays Postgres's,
because the rule that refused is Postgres's.

**Why it matters:** this is where "a super user creates a tenant in the
browser" becomes possible, and where the two tokens are proven to stay in
their lanes over HTTP: a platform cookie at a tenant route is a 401, a tenant
cookie at the platform is a 401, and the platform reads no tenant's content
while managing every tenant's record.

**Observed** (`plan/tenant-management-phase4-walk.mjs`, 11/11 on `pnpm dev`):
- login 200 with a four-part `rag_platform` cookie; a non-super account, a
  wrong password and an unknown email each 401 with one message;
- create: a bad slug 400 in zod's words, `platform` 400 in Postgres's,
  `probe-tm` 201 with 0 members, the same slug again 409;
- edit: the new name and `--accent:#0f766e` in the rendered chat page; a
  bad colour, an http logo and a slug edit each 400;
- applications: no timezone → the trigger's own sentence; on → 200;
  `max_stay_nights: 0` → "a whole number of nights from 1 to 60"; 3 and 60
  stored and returned; an unknown key 400;
- members from the platform: unknown email 404 naming `member:add`, an
  owner 201 (case-insensitive email), a staffer 201 and two listed with
  emails, a duplicate 409, demoting the only owner 409 "Tenant 334 would be
  left with no owner";
- the owner's own route: lists 2, promotes the staffer to admin; that admin
  gets 403 "Your role (admin) may not do this (members:manage)" there and
  200 on the documents list;
- archive: page, admin page and chat route 404; the platform GETs the
  tenant by id with `archivedAt` set; unarchive brings the page back;
- bookings off 200 with no key left, again 404;
- the `platform_admins` row deleted mid-session → 401 on the next request
  and the session GET says `platform: false`;
- typecheck clean, tests unchanged, staff-cases 13/13, verify 109/109.

**Worth knowing: the dev server compiled what `tsc` refused.** The walk
passed 11/11 before the build did: Next's dev compiler let an update row
typed `Record<string, unknown>` through, and `tsc` did not. Typed as the
table's own `Update`, a typo'd column is now a compile error, which is the
point of the hand-written types.

## Tenant management, Phase 5: the screens · code done 2026-09-29 (the browser walk is Phase 7)

**What:** `/platform`: a login form until the session says so, then the
tenant list and one form per tenant. The form creates a tenant from three
fields, and edits everything else: names, logo and banner, the five theme
colours with a live preview, the fallback messages per language, the
bookings application's config as plain fields, the members, and archive.
`/platform/reset` closes the invite detour of Phase 2. `/t/<slug>/admin/members`
is the owners' Members screen, and the knowledge base shows a Members tab to
owners. One members panel serves both the platform and the tenant screen.

**Why it matters:** this is the feature the user asked for, in the browser:
a super user creates and edits tenants, and owners manage their staff's
roles, with no command line. The command line keeps the two things a
request may not do: invite a new account (the service key) and delete a
tenant for good (guest data and photos).

**Observed:**
- typecheck clean; `/platform`, `/platform/reset`, `/t/villa/admin/members`
  and `/t/villa/admin` render 200 on `pnpm dev`;
- the platform's "Forgot password?" answers the generic sentence, as the
  staff one does;
- the Phase 4 walk 12/12 with the new 6b: the platform adds ITSELF as owner
  by user id (201, three listed) and removes itself (200, two left, the
  other owner keeping the trigger quiet); staff-cases 13/13; web tests 17/17.

**Worth knowing: generalise, do not copy.** `LoginForm` and `ResetPassword`
were the staff screens' and took the platform's paths as props (bookings
Phase 4 had already extracted the login form so a second copy could not
drift; this is the same rule one step on). `addMember()` grew a second key,
`userId`, because a browser legitimately knows one id, its own, and
"Make me an owner" (plan § 8 q5) is that id and nothing else. The theme
preview is the page's own mechanism, a `.tenant-root` carrying custom
properties through `style`; there is no `<style>` tag and no new CSS.

## Tenant management, Phase 6: proving the walls · done 2026-09-29

**What:** every suite on the finished code, one new isolation check, and
the tenant-filter grep read line by line.

**Why it matters:** plan Rule 2 says each wall is tested alone, and Rule 5
says both walls for everything new. Phase 1 built the SQL-level checks into
verify as the schema landed; this phase adds the one that only the pipeline
can make (a platform token through the routes' own functions) and re-runs
the lot.

**Observed:**
- pipeline isolation 21/21 on tokens, 20/20 with filters alone: the new
  check, villa's context on a platform token, reads 0 documents, 0 chunks,
  a null document and a null transcript; it does not run under
  `--filters-only`, because there a platform token and villa's are the same
  service client, and the comment says so: that wall is Postgres's alone;
- bookings isolation 29/29 both ways; rooms 30/30; verify 109/109;
  staff-cases 13/13; the Phase 4 walk 12/12;
- battery 56/61: Phase 0's four, plus `leak-2`'s control (below);
- the grep: every pipeline query on the four content tables carries its
  tenant; `listTenants()` alone reads across tenants, on purpose.

**Trap met: an identical prompt, a different answer.** `leak-2` failed 4 of
4, and the half it exists for, northwind refusing villa's Wi-Fi password
with 0 chunks retrieved, held every time. Its control, villa answering the
same question, is what changed: the same five chunks with the same five
scores, the same 1957-token prompt, and `gpt-4o-mini` answering at 11:xx
and 14:xx (27 and 24 output tokens) and refusing at 16:xx (11 tokens, the
marker). The password is whole in the chunk. When retrieval, prompt and
data are byte-for-byte the same and only the reply moves, the cause is the
model, and the record says so rather than rewording anything (Rule 3,
R-18).

**The bundle**, once the user stopped `pnpm dev`: `next build` clean, with the
twelve new routes and three new pages in its table; 68 files under
`apps/web/.next/static/` contain none of nine secret names (the rule 2 list
plus `app_super`, `platform_admins`, `rag_platform`, `ADMIN_COOKIE_SECRET`)
and none of five secret values read from `.env` (the service and secret
keys, the cookie secret, the OpenAI key, the signing key's private `d`);
the positive twin, `members:manage` from the client-side permission table,
is in 4 of them, so the grep looked at the right files.

## Tenant management, Phase 7: the browser walk · done 2026-09-30 (by the user)

**What:** the plan's script, with the real super account: a tenant created
at `/platform`, its theme previewed live, bookings switched on with the
new limits, "Make me an owner", every tab as owner including Members, the
last-owner refusal, villa as staff with the knowledge base read-only and
the Rooms and Holidays tabs gone, archive (chat 404) and unarchive,
`tenant:remove --yes` with the counts and the sweeper. The user's verdict:
"all as described".

**Why it matters:** every earlier phase proved a route or a policy; this is
the feature as a person meets it, and the one check no script makes (the
preview, the hidden tabs, the sentences on screen).

**Observed:** nothing did not match. The villa-as-staff step used the
user's own account (`member:add … staff`, then `member:remove`) because
the test account's password was lost; that path sends no email, which is
the path the plan recommends anyway (§ 8 q3).

## Tenant management, Phase 8: the record · done 2026-09-30

**What:** D-075–D-079 in `decisions.md`, D-041 marked reversed, D-039 and
D-038 marked amended and extended, D-042 amended to ten definer functions
with the reason each one is; R-42–R-44 in `risks.md` and an "after tenant
management" paragraph; CLAUDE.md's header paragraph, layout, commands,
rules 3 and 8, traps 22–24 and the staff convention; flow.md's route table,
"Admin" and a new "Platform" paragraph; the plan's Phases 7 and 8 and its
status line.

**Why it matters:** CLAUDE.md is what the next session reads first, and it
now says that roles exist, that the platform is a second token shape that
reads no content, that a route names its permission or does not compile,
and which three traps this plan met.

## One header nav, by role · done 2026-09-30

**What:** every tenant page (chat, book, knowledge base, unanswered,
bookings, rooms, holidays, members, reset) draws its header links from one
component, `components/tenant-nav.tsx`. The links come from one pure
function, `navItems()` in `lib/nav-items.ts`: Chat and Book for everyone,
then each staff page this role may open by `lib/permissions.ts` and this
tenant has by `lib/nav.ts`, then Log out.

**Why it matters:** before this, each screen hand-picked its own links.
Holidays had no link to the knowledge base, Unanswered had none to
Bookings, and only the knowledge base linked to Members. Now every page
offers the same set for the same person, and a new page is added to the
list in ONE place. The header is still a courtesy. The pages still 404 on a
missing feature and the routes still answer 403 on a missing permission.

**Observed:** web tests 23/23. The six new ones pin the header for a
visitor, staff, admin and owner on harbor-, villa- and northwind-shaped
tenants: staff see `Knowledge base, Unanswered, Bookings`; admin adds
`Rooms, Holidays`; owner adds `Members`. All 27 tenant pages answered as
before against `pnpm dev`.

**Trap avoided:** the features come from the same checks the pages 404 on
(`hasApplication`, `bookingType === 'per_room'`, `hasBookingPage`), so a
button never leads to "No such workspace".

## The booking page says the tenant's max stay up front · done 2026-09-30

**What:** the tenant's `max_stay_nights` now reaches the booking page,
the quote and `parseRequest()` through `parseConfig()` (`maxStayNights`,
default 14). The Nights field says "Up to N nights" before anything is
typed, and turns red as soon as N is passed.

**Why it matters:** before this, only `request_booking()` knew the
tenant's number. A customer found out on submit, after filling in the whole
form, and a tenant who allowed more than 14 nights could never get them.

**Observed:** villa set to 3 for the check showed "Up to 3", and its quote
refused 4 nights with `A stay is at most 3 nights.` Restored afterwards.
Bookings tests 96/96, including the new ones for a tenant's own limit and
for two bad configs refused.

**Then the booking horizon, the same way:** `max_advance_days` (default
365) now sets the page's latest date, the quote's check and
`parseRequest()`'s, counted from the tenant's today like
`request_booking()`. The date field says "Up to <date>". Villa set to 30
days showed "Up to Fri, 30 Oct 2026" and refused 1 December. Restored, it
quoted 1 December again. Bookings tests 97/97.

## Closed dates · done 2026-09-30 (D-080)

**What:** staff mark a date Closed on the Holidays screen, and nothing can
be booked on it, by a customer or by staff, until it is reopened. A date
with confirmed bookings cannot be closed, and the message says how many.
The booking page lists closed dates, the Bookings screen shows them, and
the chatbot says the business is closed that day.

**Why it matters:** before, the only way to stop bookings on a day was to
book it out by hand, and the chatbot would have called it taken.

**Observed:** the trigger holds alone. The same raw insert is refused on a
staff token and on service_role (`23514 closed on …`), and so is
`request_booking()` called straight on a chat token. Their twin, the day
after, books. A request made before its date was closed is flagged, its
confirm refused, and decline works (rooms 30–33).

**Trap avoided:** a new sentence in the tool text looked harmless and cost
a leak case (0/6). The explanation went into the tool result instead,
where only a closed date brings it in, and the tool text stayed
byte-identical to its baselines.

## A price with no date · done 2026-09-30 (D-081)

**What:** "room rates please" at villa or harbor now answers "Our rates
vary depending on whether your visit falls on a weekday, weekend, or
holiday. Please provide your preferred date so I can check and share the
correct rate with you." (Taglish and Tagalog too), instead of the refusal
or a model-worded question.

**Why it matters:** the rates left the documents (D-074), so with no date
there was nothing to retrieve and no tool call, and harbor refused 2 of 3:
the visitor was told we knew nothing about our own prices.

**Observed:** villa 2/2, harbor 2/2, Taglish 1/1; the deposit still
₱2,000; a dated question still priced by the tool; northwind still
refuses. Battery 56/61, none of the five failures on this code path.

**Trap avoided:** swapping only the refusal left villa's own "Which date?"
wording untouched (4 of 4), and an up-front code answer would have eaten
the deposit answer. The rule is "no tool and no figure", which keeps every
real answer to "how much".

## Every price says which rate it is · done 2026-09-30 (D-082)

**What:** the chatbot now writes "₱16,000.00 (weekday rate)", "₱20,000.00
(weekend rate)", holiday or peak, for villa and harbor.

**Why it matters:** a guest sees why Saturday costs more than Thursday,
and the label comes from the same SQL branch as the amount, so it cannot
name one rate and quote another.

**Observed:** rooms 23b: weekday 1600000, weekend 2000000, peak and
holiday 2500000, each with its own label. A separate label field was
ignored 0 of 4; in the price text it was quoted 5 of 5. Battery 58/61;
`book-for-me-harbor` fails 1 of 4 even without the label today.

**Trap avoided:** re-running `schema-customer-booking.sql` would have put
the inline unit_price() back, and the label would have been a second
opinion. That step is now guarded on rate_kind().

**Found, not fixed:** a holiday's surcharge is missing from the price the
chatbot quotes without a guest count (24 December: ₱20,000.00, really
₱24,000.00).

## The holiday surcharge in the chatbot's price · done 2026-09-30 (D-083)

**What:** the chatbot quotes 24 December at ₱24,000.00 (holiday rate),
not ₱20,000.00: the price for that date with the calendar's surcharge,
the same amount the booking page quotes.

**Why it matters:** a guest told ₱20,000 in the chat and ₱24,000 on the
page loses trust in both, and the user had it on their bug list.

**Observed:** the probe's peak day 2500000 base, 2900000 day price, equal
to the page's quote; the three chat checks above; battery 58/61, known
failures only.

**Trap avoided:** the new column changed the function's return type, so
re-running the older schema file would have failed half-way. Its step is
guarded on the new column. And the isolation check D-082 had quietly
broken was found here and fixed, with D-082's record corrected.

## "What rooms do you have?" lists the rooms · done 2026-09-30 (D-084)

**What:** at harbor, "what rooms do you have?" or "Anong mga kwarto ang
meron kayo?" lists every room with its guests and description, no price,
and says a date gives availability and rates. "Do you have any rooms
available?" still asks for a date.

**Why it matters:** a guest browsing got "Which date?" before seeing what
the inn offers, 5 times in 5.

**Observed:** four phrasings listed, no "₱" in any; "May kwarto ba kayo?"
would not list even with a stronger line (0 of 3), so it asks for a date
as before. Battery 57/61, no failure on this path.

**Trap avoided:** the first version also took "Do you have any rooms
available?", the question `rt-ask` pins to ask for a date. Found in the
battery's log, not by the verdict (it passed that run), and put to the
user rather than rewritten either way.

## The extra-guest fee without a date · done 2026-09-30 (D-085)

**What:** "how much is per extra guest?" now gets the fee straight away:
villa ₱250.00 above 30 guests, up to 45; harbor per room, and which rooms
take no extra guests. It used to ask for a date.

**Why it matters:** the fee never depends on the date, so asking for one
was a wrong answer, and D-081 (this session) had caused it.

**Observed:** 3 of 3 per tenant, English and Taglish. Battery 56/61, no
failure on this path.

**Trap avoided:** a room whose rate covers its maximum (2 of 2) read as
"each guest above 2, up to 2", and the model invented "up to 4". Numbers
that contradict each other get "fixed" by the model; the line now says
what they mean.

## The chatbot knows the booking horizon · done 2026-09-30 (D-086)

**What:** "How far in advance can I book?" is answered (365 days: up to
30 September 2027, stays up to 14 nights), and a date past that is "not
yet bookable", with no price, instead of "Yes, open".

**Why it matters:** the chat was telling guests a date was open and what
it cost, when the booking page would refuse it.

**Observed:** 8 of 8 live checks on villa and harbor, including the last
bookable day still open and the deposit question untouched. Battery 55/61,
nothing on this path; `date-docs` 4 of 4 on repeat.

**Trap avoided:** the page, the request check and now the chatbot each
needed "today + max_advance_days". Written three times, the three could
drift; it is one function, `lastBookingDate()`.

## "What rooms are available?" on every tenant · done 2026-09-30 (D-087)

**What:** harbor and alteza list their rooms with maximum guests and no
price, every time; villa lists the bedrooms its documents describe.

**Why it matters:** D-084 worked for some wordings and not this one, the
one the user tried. An instruction that usually works is not a feature.

**Observed:** 2 of 2 on each tenant; battery 55/61, nothing on this path.

**Trap avoided:** checking the log first showed the rule HAD fired, so the
fix was not a wider pattern but a guarantee after the model: keep its
answer when it names the rooms, write the list when it does not.

## A named fee is answered from the documents · done 2026-09-30 (D-088)

**What:** "how much is the reservation fee?" at alteza says it is half of
the total, deducted from it, non-refundable; it used to ask for a date.
Harbor, whose documents do not say, gives its fallback.

**Why it matters:** D-081 (this session) was overwriting correct answers
that happen to hold no number.

**Observed:** alteza 2 of 2 and in Taglish, villa unchanged, battery 56/61
with only known failures.

**Trap avoided:** "no digit in the reply" looked like a safe test for "the
model did not answer a price". A fee stated as a fraction is an answer
with no digit. The question, not the reply, now decides.

## Suggested questions on a new chat · done 2026-09-30 (D-089)

**What:** a super user sets up to six questions per tenant on the
platform form; a visitor sees them as buttons on a new chat, and a click
asks the question.

**Why it matters:** a first-time visitor sees what the assistant can
answer, and the business steers them to its best answers.

**Observed:** verify 102b (the shape rule, the public read, null clears);
harbor's page shows its four sample questions, villa's shows none.

**Trap avoided:** `tenant_public()` changed its return type, so the older
`create or replace` in schema-roles.sql would have failed on a re-run;
it is guarded on the new column. And the column goes out through
`tenant_public()` only, the one door a token has to `tenants`.

## Slots managed on their own screen · done 2026-09-30 (D-090)

**What:** owners and admins add, edit, retire and delete booking slots at
`/t/<slug>/admin/slots`; before this, slots could only be added in SQL.

**Why it matters:** a business can add an "Evening" slot or stop selling
one without a developer, and nothing it does can strand a booking.

**Observed:** rooms 34–37: each rule refused in words and by Postgres
alone; the chat token writes nothing; a retired slot is offered nowhere
and its booking keeps its name. Every other suite as before; battery 56/61.

**Trap avoided:** a retired slot filtered from the slot LIST but not from
availability would still have been offered by the chatbot. The check that
asked availability directly caught it.

## A thinking animation while the bot answers · done 2026-09-30

**What:** "Searching the knowledge base…" is replaced by three pulsing
dots, shown before the sources arrive AND while the answer bubble is still
empty (a tool answer is held, not streamed, so that gap can be seconds).

**Why it matters:** the text read like a system log; the dots are the
familiar "someone is typing".

**Observed:** typecheck; screen readers get role="status" "Thinking";
reduced-motion keeps the dots still. The animation itself is for a browser.

## Tables, Phase 0: the baseline · done 2026-10-04, on `feat/tables`

**What:** every suite run on `89dfd49` with no code changed, and the six
probe replies of plan/tables.md saved verbatim, so Phase 3's tables can
be compared with today's lines, reply for reply.

**Why it matters:** the plan edits prompt text (the tool instruction lines
and the per-turn lines in `dates.ts`) and the chat screen's rendering.
"Nothing else moved" can only be shown against numbers and text taken
before the first edit.

**Observed, all in `plan/baseline/*-tables-phase0*`:**
- tests 13 + 14 + 99 + 5 + 346 + 27, typecheck clean; verify **109/110**:
  the one failure is status.md's open item (villa has a `staff` member,
  which "an owner changes a role in its tenant only" assumes it has not;
  the cross-tenant update touched 0 rows), not this plan's;
- Northwind's prompt byte-identical to `northwind-prompt-pre-bookings.txt`;
  villa's tool definitions byte-identical to
  `villa-tools-post-villa-prices.txt`; **harbor's differ from
  `harbor-tools-pre-customer-booking.txt` in the slot list only:** harbor
  now has a "Day Tour (from 08:00, 7 hours)" slot beside Night, added on
  the Slots screen (D-090; no script or fixture creates it), and the
  description and the `slot` enum are built from `listSlots()`. Data, not
  code. `harbor-tools-tables-phase0.txt` is this plan's harbor baseline,
  and CLAUDE.md rule 1 now names it;
- battery **56/61** (`original 9/10 · tool 9/9 · lang 8/10 · date 11/11 ·
  rooms 12/13 · book 4/5 · price 3/3`): `antecedent` and `lang-followup`
  (the known two); `lang-tagalog-2` (its 1-in-7 flip: passed 2 of 2 on
  repeat); `rt-leak-2` and `book-for-me-harbor` failed **3 of 3** with the
  run on 18 October 2026, a Sunday, the date-driven flips trap 24 records
  (villa calls a "Garden Room" free "as part of the whole property";
  harbor checks availability and asks to confirm instead of naming the
  page). So the count to hold in Phase 3 is **57/61** with these four, on
  this date;
- the six probes (`probes-tables-phase0.txt`): every list is lines today.
  Harbor's room list is `- Room (up to N guests): details`; its dated list
  is `- Room (up to N guests): ₱price (weekend rate)` then `Taken: None.`;
  villa's day is a sentence, then `Open:` with three `- Slot ₱price` lines,
  then `Taken: None.`; "Room rates please" is D-081's sentence; the Taglish
  extra-guest answer is two sentences with the fee. **Villa's room list
  came back with `**Dalisay**`**, markdown bold the model wrote on its own,
  which the screen shows as asterisks: out of this plan's scope (Rule 1,
  one block syntax), recorded for the walk.

**Trap avoided:** the harbor diff could have been read as "the baseline
is wrong, overwrite it" or as "code changed". Reading the diff showed one
slot, and `listSlots()` is where it comes from; the file is replaced with
its reason written down.

## Tables, Phase 1: the renderer · done 2026-10-04, on `feat/tables`

**What:** the chat draws a pipe table in a reply as a `<table>`.
`apps/web/lib/tables.ts` (`parseSegments()`, pure, no dependency) splits a
reply into text and table segments; `components/reply-text.tsx` hands
every segment to React as children; `.reply-table` CSS beside `.bubble`;
the assistant bubble in `chat-screen.tsx` renders `<ReplyText>`. No prompt
text changed.

**Why it matters:** plan/tables.md Rule 1. The chat has relied on "never
markup, always text" since the POC. A table had to arrive without giving
that up, so the parser knows ONE block shape and produces strings, and the
component puts them in `<td>` as text. A `<script>` in a cell is six
characters in a cell (`reply-text.test.ts`).

**Observed:**
- web tests 46/46 (15 parser, 4 component, the 27 before); typecheck clean;
  `grep dangerouslySetInnerHTML apps/web` prints nothing. vitest needed
  two config lines: the `@/` alias and `jsx: 'automatic'`;
- a reply with no table is ONE text segment byte for byte (tested), and
  the six Phase 0 probe replies hold 0 `|` characters, so they render as
  before;
- the parser is strict on the separator and tolerant below it: a block
  without `|---|` is text, a separator with no header is text, a short row
  is padded, a long one cut, a row still streaming (no closing `|`) is text
  under the table, a `|` in prose does nothing;
- end to end (`plan/tables-phase1-doc.mjs`, `doc-tables-phase1.txt`): a
  three-row table document ingested into northwind and asked for word for
  word came back as the pipe table, 3/3 rows and the separator line; the
  document deleted after (`true`), northwind back to its one document.
  The first run failed to delete it (the script read `documentId` where
  `IngestResult` says `id`), was cleaned up by title and re-run.

**Owed to Phase 4:** the browser look of that reply. The static markup is
tested; the pixels are not.

## Tables, Phase 2: the code-written tables · done 2026-10-04, on `feat/tables`

**What:** the two replies code writes for a list are now tables.
`packages/rag/src/tables.ts` (`pipeTable()`, the ONE writer; a `|` or a
newline in a cell becomes a space). `roomListReply()` (D-087) writes
`| Room | Guests |` (Tagalog `| Kwarto | Bisita |`). New
`rateCardReply()` in `tools.ts` (plan § 7 q1, amending D-081): a price
asked with no date, that called no tool and holds no figure, gets every
priced unit's weekday, weekend and holiday rate per slot from
`bookingPage()`, the public page's own read on the chat token, with the
"a holiday can carry a surcharge, tell me a date" sentence under it;
`PRICE_NEEDS_DATE` is the fallback when no card can be built. A tenant
with one unit gets no Room column. Both `answerQuestion` paths pass the
card into `explainPrice()`; the stream already held such turns.

**Why it matters:** "room rates please" now shows the rates, as a visitor
expects of a price list, and not one figure of it comes from the model:
the rows are `unit_rates`, formatted by `money()`. The holiday column is
exactly what `unit_price()` charges on a calendar day (`holiday_price`,
or the weekend price when none is set), and the surcharge, which is per
date, is named in words, never guessed.

**Observed:**
- pipeline tests 351/351 (2 writer, 3 rate card, the room list rewritten);
  typecheck clean; northwind's prompt byte-identical (no prompt text
  changed: the card is read by `answer.ts`, never by `buildPrompt()`);
- the six Phase 2 probes (`probes-tables-phase2.txt`): "What rooms are
  available?" at harbor, the D-087 question the model answers "Which
  date?", is the 4-row table, in English and in Taglish; "Room rates
  please" is the card at villa (3 slots, no Room column) and harbor (4
  rooms × Night); "Magkano po ang rates niyo?" is the Taglish card; the
  security deposit keeps its ₱2,000 (D-081's gate unchanged). Harbor's
  card lists Night only: its new Day Tour slot has no `unit_rates` row, so
  the page does not offer it either (the same filter);
- battery **55/61** (`original 8/10 · tool 9/9 · lang 8/10 · date 11/11 ·
  rooms 12/13 · book 4/5 · price 3/3`): Phase 0's four (`antecedent`,
  `lang-followup`, `rt-leak-2`, `book-for-me-harbor`, the last two 18
  October's flips) plus `leak-2`, whose leak half held and whose villa
  CONTROL refused the Wi-Fi question (trap 24's recorded flip), and
  `lang-tagalog-2`; both 1 of 2 on repeat. Neither reaches this phase's
  code: northwind has no tools, and the pets question has no price word.
  The rate card FIRED on two turns, both setup turns of `lang-pin-window`,
  which passed, the same two turns D-081 recorded.

**Cost, recorded:** D-081's cost grows. "How much is parking?" at villa
used to get the rates sentence; it now gets the rate table. The gate is
the same (a price word, no date, no figure in the reply), so the fix, if
one is wanted, is a narrower gate, not a different card.

## Tables, Phase 3: the model's tables · done 2026-10-04, on `feat/tables`

**What:** the model is told to write a table where it used to write lines,
in the places that already hold per-tenant prompt text and nowhere else
(plan/tables.md Rule 3). `tools.ts`: villa's "Open:/Taken:" two lines are a
`| Slot | Status | Price |` table (no Price column for a rate-less tenant);
`PRICE_LINES` point at the Price column and a Total column; harbor's
one-room-per-line list is a `| Room | Guests | Price |` table, then
"Taken:"; `extraGuestLines()` hands the model the terms as a table written
in code (`pipeTable()`) to copy. `dates.ts`: `ROOM_LIST_LINES` ask for
Room, Guests, Details; `WHOLE_PROPERTY_ROOM_LINES` for Room, Details. Each
instruction is an example of what TO write (D-017). The battery gained
`tableOk()` (its own parser, not the browser's, so a bug cannot bless
itself), judged on `rt-list`, `rt-guests` and `tool-partial`, judged
absent on `price-villa`, printed on every rt-*, tool-* and price-* case.

**Why it matters:** the tables now reach the screen from every writer. The
six Phase 0 probes, every one lines on 2026-10-04 morning, are six tables
(`probes-tables-phase3.txt`), and the model pads its columns with spaces,
which the browser's parser trims.

**Observed:**
- tests 351/351, typecheck clean; northwind's prompt, villa's and
  harbor's tool DEFINITIONS byte-identical to their baselines (the
  instruction lines are not in the definitions);
- **run 1 (52/61) found two checks stricter than Rule 4 and one real
  regression.** `price-villa-guests`, one slot asked, was answered in a
  sentence, which Rule 4 wants, and the check demanded a table: the check
  was wrong, not the reply. `rt-taken` answered "the Sea View Suite is
  taken" and then offered the other rooms as a table: a better reply than
  the bare sentence, so the check now asks that "taken" come BEFORE any
  table. `rt-leak` ("Is the Overnight slot at Villa Amihan free?", asked
  of harbor) fell to 0 of 3 (runs 1–4): with "one sentence, then a table"
  the model opened with "the Overnight slot is free at Harbor Inn". It
  had passed before on word order alone ("rooms available for the
  Overnight slot" never matched the regex). A prohibition ("never call it
  open") held 1 of 3. An example sentence ("Harbor Inn has no room or
  booking period by that name. Here is what is open on that date:") held
  **3 of 3**, written verbatim, and the check now accepts a reply that
  disclaims the period by name (`disclaims`), while a bare "the Overnight
  slot is free" still fails;
- **runs 5, 6, 7: 56, 57, 57 of 61**, the Phase 0 set (`antecedent`,
  `lang-followup`, `rt-leak-2` and `book-for-me-harbor` on 18 October)
  with the known model flips moving alone: `leak-2`'s control in run 5,
  `lang-tagalog-2` in run 7, and `book-for-me-harbor` passing in run 7.
  `tool 9/9` in all seven runs: no documents or tool answer was lost to a
  tables sentence (trap 10 did not fire). Table verdicts: 13–14 true of 26
  printed per run; true on every list answer, false on every one-slot
  answer, three runs out of three.

**Trap avoided:** run 1's three failures read like "the model cannot do
tables". Reading each `why:` line showed two were my checks contradicting
the plan's own rule, and one was a sentence-order regression the old
check had never really tested. Trap 24's instruction, repeat before
rewording, is what turned 0 of 3 into a wording fix instead of a shrug.

## Tables, Phase 4: the browser walk · HTTP half done 2026-10-04; the walk is owed to the user

**What:** without a browser to drive, the half that can be proven over
HTTP was: the running `pnpm dev` answers `/api/t/harbor/chat` with the
room-list table (the Details column written by the model, well-formed,
4 sources), so the dev server is on the Phase 2–3 code; and a dated room
question on the streamed form arrived as **1 `tool` event then 127
`delta` events**, token by token ("On", " ", "18", " October", …), saved in
`plan/baseline/stream-tables-phase4.txt`. So a chunked tool turn is NOT
held: the header line lands as text, the separator turns it into a table,
and the rows fill in cell by cell. That is plan § 2.2's moment, and it is
what the walk should watch once.

**Owed to the user (plan § 5 Phase 4), with `pnpm dev` running:** on villa,
harbor and alteza, desktop and 360px, as a visitor: "What rooms do you
have?", "What rooms are open on 18 October 2026?", "What's open on 18
October 2026?" (villa), "Do you have a room for 5 people on 18 October
2026?" (harbor), "Magkano ang extra guest?", "Anong mga kwarto ang meron
kayo?", "Room rates please". Each table scrolls sideways on the phone and
never overflows the bubble; prices line up on the right; a refusal
("What is the capital of France?") and a greeting ("hello") are untouched.
Watch the dated room question form on screen.

## Tables, Phase 4: the walk, and the first request from it · done 2026-10-04

**What:** the user walked Phase 4 ("done testing") and asked for the
redundant words to go: "₱4,500.00 (weekend rate)" on every row of a
one-date table. The rate kind left the price text (D-082 amended): each
row carries `price` as the bare amount and `rate` as its own field (none
on a closed row), and the instruction lines ask for the rate once, in the
sentence above the table. `reply-text.tsx`'s comment and six tests follow.

**Why it matters:** the label was put INSIDE the price so the model would
say it at all (D-082 measured a separate field ignored 0 of 4, with no
instruction asking). A table changed the economics: the same four words
on four rows. The information is kept, said once: "On 18 October 2026, a
weekend, these rooms are open:".

**Observed, three wordings deep:**
- tests 351/351, typecheck, three baselines byte-identical throughout;
  the six probes: six tables, 0 "(… rate)" labels, each dated reply naming
  the rate once (`probes-tables-phase4-rate.txt`);
- **run 1 (55/61)** moved two cases. `rt-tagalog` copied harbor's full
  example sentence verbatim, in English (tl 0, en 8): the example became
  a FRAGMENT ("…on 8 October 2026, a weekday…") and Taglish came back 3 of
  3 ("Yes po, may mga bakanteng kwarto tayo sa 18 October 2026, which is a
  weekend"). `price-villa` lost its price from the sentence and fell to a
  table of every slot, 4 of 4: `PRICE_LINES` gained the one-slot sentence
  to write ("The Overnight on 8 October 2026, a weekday, is ₱16,000.00."),
  and it came back 3 of 3, verbatim;
- **run 2 (56/61)**: the Phase 0 set less `lang-followup` (passed), plus
  `leak-2`'s control flip and `rt-inactive`, which on repeat is 1 of 3
  the generic "Harbor Inn has no room or booking period by that name" and
  2 of 3 the documents' "closed for renovation"; both refuse the room, so
  the check now accepts both. `tool 9/9`, `price 3/3`, `lang 10/10`;
  0 labels left in any reply.

**Trap avoided:** three wording edits, each measured 3 of 3 on its case
before the full run, and the full run read case by case. The rt-leak
sentence from Phase 3 turned up again under rt-inactive, which is the
cost of an example the model likes: it uses it where it fits.

**Request 2 (the look):** "simple css styling, header background and
even:odd alternate stripe". `.reply-table` now tints the header with
`--accent-soft` (a theme key, so a tenant's accent colours it) and every
even row with `--bg`; the per-cell borders are gone. CSS only; web tests
46/46; the dev server picks it up without a restart. Then, the user: the
table is `width: 100%` of the bubble, so it consumes the space, and a
`--line` divider stands between columns (none before the first). An
amount column is decided per COLUMN in `reply-text.tsx` (every filled cell
an amount): its cells right-align, its header is centred. **On a phone
(≤ 560px) each row is a card:** the first cell is the title (tinted), each
other cell a line with its column name in front (`data-label` on every
`<td>`, an escaped attribute), empty cells left out; the header row is
visually hidden, kept for screen readers.

## Tables, Phase 5: the record · done 2026-10-04

**What:** D-091 in `decisions.md` (the decision, the why, every number
from Phases 0–4); CLAUDE.md's header gains the tables paragraph, the
Layout block `reply-text`, `lib/tables.ts` and `packages/rag/src/tables.ts`,
rule 1 the `table:` verdicts, and the Frontend convention its one
exception; flow.md's diagram line and a step 11d; plan/tables.md marked
complete. The plan is done: five phases and a walk in one day, on
`feat/tables`, five commits so far.

## Emoji where one fits, and **bold** drawn · done 2026-10-04 (D-092; D-091 amended)

**What:** one paragraph in the base prompt asks for an emoji where it fits
(examples, at most two, never in a cell, none in the refusal); the
code-written room list, rate card and rates-need-a-date sentence carry a
fixed one. `isRefusal()` strips emoji at the edges, `refusalFilter` holds
through a leading or trailing one, `storedReply()` saves a decorated
refusal as the exact marker. `parseInline()` draws `**bold**` as
`<strong>` with a text child, in prose and in cells; `isAmount()`
tolerates a leading emoji.

**Why it matters:** the user asked for expressive replies and had seen
`**test**` on screen. Both without a markdown library: two shapes, parsed
by hand into elements. The refusal path had to be made tolerant FIRST, or
"I don't know… 😔" would have reached the screen as the marker and left
the unanswered list blind.

**Observed:** tests 353/353 (+2 refusal, +4 parser, +3 component);
typecheck; villa's and harbor's tool definitions byte-identical;
northwind's prompt differs by the paragraph alone, saved as the new
baseline `northwind-prompt-post-emoji.txt`. Battery **57/61**: the known
set (`antecedent`, `rt-leak-2`, the `leak-2` control and `lang-tagalog-2`
flips); `tool 9/9 · price 3/3 · book 5/5`. Emoji in 19 of 61 replies
(💰 4, ✅ 4, 😊 2, 📅 2, 👋 📞 🐾 🐶), none in a cell. Six probes: one
model-added emoji in four model replies; the code-written ones carry
theirs (`probes-emoji.txt`).

## A price question about something else is not the rate card · done 2026-10-04 (D-093)

**What:** `asksUndatedPrice()` needs a stay word or no object at all; the
rest is the documents' question. **Why it matters:** "How much is coke
zero" was answered with the resort's rate card and a request for a date.
**Observed:** tests 355/355; the three reported questions are the
friendly refusal, the bare ones the card, the deposit its figure; battery
57/61, the known set; no prompt text changed.

## Room cards with photos in the chat · done 2026-10-04 (D-094)

**What:** a room-list reply at a per_room tenant is one card per room
with its first photo, a labelled line per column, and a lightbox (dark
overlay, arrows, count, Escape). `roomPhotos()` in `@rag/bookings` joins
active units to their public photo URLs by name; `meta.roomCards` and the
JSON `roomCards` carry them; `room-cards.tsx` draws the reply's table as
cards. **Why it matters:** a visitor asking about rooms sees them.
**Observed:** tests 355 + 55; typecheck; isolation 30/30 both ways; the
dev server's meta with harbor's and alteza's photos; battery 56/61 with
`lang-taglish` a 2-of-2-on-repeat flip. **Owed:** the browser look (the
cards, the lightbox, the phone), yours.

## A Photo column on the rate card and every room table · done 2026-10-04 (D-094 amended)

**What:** the photos go with every per_room turn, flagged `cards` or
`column`; in column view a room table gains a Photo column whose View
button opens the shared lightbox. **Observed:** web 56; typecheck; the
rate card, a dated table and the room list at harbor each flagged as
designed over HTTP, villa untouched; battery 57/61, the known set.

## A staff booking is born pending · done 2026-10-04 (D-095)

**What:** `createBookings()` defaults to pending; the route's schema drops
`status`; `confirmBooking()` + `PATCH /bookings/[id]`; a Confirm button on
a pending row; `sql/schema-pending-default.sql` for the column default
(the user runs it); every seeding tool passes `status: 'confirmed'`.
**Observed:** rooms 40/40 (check 4b), isolation 30/30 both ways, battery
57/61 the known set, tests and typecheck green. **Trap met:** the
isolation "same slot again is a 409" check, seeding with no status, made
a pending row instead of a 409 and left it in villa's real calendar,
twice; both deleted by id (#4031, #4040), and the check now seeds
confirmed. **Owed:** the SQL file, and the screen walk.

## A note on every decision · code done 2026-10-04 (D-096); the migration is owed

**What:** `decision_note` on bookings; `confirmBooking`, `cancelBooking`
and the request decision take a note; `PATCH /bookings/[id]` gains
`action: 'cancel'` and `note`; the screen's three prompts ask for one and
the rows show it. **Observed:** tests 99/355/56, typecheck clean.
**Owed:** `sql/schema-decision-note.sql` (and `schema-pending-default.sql`
from D-095) run by the user; THEN rooms (check 4c), isolation and the
battery. Until the column exists every bookings list selects a missing
column, so run it before opening the Bookings screen.

## Promos, Phase 0: the baseline · done 2026-10-04, on `feat/promos`

**What:** every suite on `b6c81b6`, with the two owed SQL files confirmed
in first (the column present; a raw insert born pending), § 7's five
questions answered with every recommendation.

**Observed, all in `plan/baseline/*-promos-phase0*`:**
- verify **109/110** (the known roles item), after a D-095 catch-up: five
  of its own row builders (`book()`, `newBooking()`, `booking()`, the
  expecting-failure helper, the staff row of the request check) named no
  status and relied on the old default; under the new default those rows
  were pending, held nothing, and 8 checks failed ("the exclusion
  constraint is missing", availability all open, a group with one clash
  saved). Each now says `status: 'confirmed'`; D-095's rule held exactly
  as designed, in a place that needed to know it;
- rooms **41/41** (4c, the decision note, green now the column exists);
  bookings isolation 30/30 both ways; pipeline isolation both ways; tests
  13/14/5/99/355/56; typecheck; northwind's prompt (post-emoji baseline),
  villa's and harbor's tool definitions byte-identical;
- battery **57/61** (`antecedent`, `rt-leak-2`, the `leak-2` control and
  `lang-tagalog-2` flips), `tool 9/9 · price 3/3 · book 5/5`. The counts
  Phase 5 must hold.

## Promos, Phase 1: the schema · done 2026-10-04, on `feat/promos`

**What:** `packages/db/sql/schema-promos.sql` (the 18th file, run by the
user): `promos` with its constraints, the per-tenant case-insensitive code
index and RLS (members read, admins write, a chat token nothing);
`bookings.promo_id` and `bookings.discount`; `promo_uses()` (distinct
pending or confirmed requests, computed), `promo_discount()` (the only
arithmetic: fixed on the first row of a stay, percent rounded half up,
capped at the night), `promo_for_request()` (the customer's one door,
definer, a reason when it does not apply, nothing for a wrong or foreign
code); the trigger with the discount in the price, the promo checked for
tenant, activity, dates and the limit under the request lock, a stored
discount kept on an unchanged booking; `request_booking()` with
`p_promo_code`, the stay priced for the automatic choice, rows inserted in
date order, `discount` returned; the 10-parameter form dropped and
schema-roles.sql and schema-customer-booking.sql guarded on `promos`.
The typed schema; verify 111–116 (§ 5's shapes script folded into 112).

**Observed:** verify **115/116** (the known roles item): a chat token sees
0 promos and inserts none (42501); the code is unique per tenant (23505)
and free at another; a wrong code and villa's code are nothing, the right
code in any case is the promo, outside its dates `'dates'`, no code gives
the automatic one; a coded request stores 10 % off every night
(`1600000 − 160000 = 1440000`, twice) with promo_id and discount; a fixed
promo lands on the first night only (`50000, 0`), its `max_uses 1` refuses
the 2nd request (23514, "has reached its limit"), a cancelled one frees it
and `promo_uses` counts 1; the trigger refuses another tenant's promo
(23503), overwrites a forged discount to null, and an edited promo leaves
the stored `160000` alone. Rooms 41/41; bookings isolation 30/30 both
ways; typecheck clean. Every existing booking: `promo_id null`, `discount
null`, `price` as it was.

## Promos, Phase 2: `@rag/bookings` · done 2026-10-04, on `feat/promos`

**What:** `promos.ts`: `listPromos` (with `uses` from `promo_uses()`),
`createPromo`, `updatePromo`, `retirePromo`, `deletePromo` (unused only;
a used one is "Retire it instead"), every input validated in words (kind,
an integer value with percent ≤ 10000, the range, the code shape, the
limit), a duplicate code refused in words (23505); `promoForStay()`,
`discountLines()`, `promoMessage()`, `optionalCode()` for the quotes.
`quoteRequest()` takes `promoCode`: the typed code or the automatic promo
through `promo_for_request()`, each line's discount through
`promo_discount()` in insert order, the total net, `promo`, `discount` and
a `promoMessage` when a typed code did not apply (nothing changes then).
`requestBooking()` passes `p_promo_code` and reads `discount` back; the
receipt carries `discount`. Staff: `quote()` and `createBookings()` take
`promoId` (a booking with a promo always has a group id, so it is ONE
use); `listBookings` carries `promoId`, `promoName`, `discount`. Error
maps: a promo's limit is a 409 in the database's words; a retired or
wrong-dated one a 400; the request's 22023 messages pass through.

**Observed:** rooms **45/45** (21a–21d new): five bad inputs refused in
words, the code trimmed, a duplicate refused, listed with 0 uses; the
chat token's quote with the code takes 10 % off each night
(`3700000 → 3330000, −370000`), a wrong code and one outside the range
change nothing and say why; the receipt equals the quote, the stored rows
name the promo with `165000, 205000`, uses 1; a fixed ₱500 lands on the
first room only in the staff quote AND the stored rows (`50000, 0`), the
limit is a `BookingConflictError` in words, a retired promo is refused by
the staff quote and is "No such promo code" to a customer, a used promo's
delete says "Retire it instead", an unused one deletes, and an edited
value leaves the stored `165000, 205000` alone. Bookings isolation 30/30
both ways; tests 99/355/56; typecheck. Three of the four checks first
failed on MY comparisons (every row against the first night's discount; an
out-of-range quote against the in-range total): the printed data was right
each time, and the comparisons were fixed, not the code.

## Promos, Phase 3: routes and permissions · done 2026-10-04, on `feat/promos`

**What:** `promos:read` / `promos:write` in `lib/permissions.ts` (ADMIN; the
test's Postgres table has the two rows: the read is admin-only because the
screen is, though `promos_select` lets any member read for the staff
form); `app/api/t/[tenant]/promos/route.ts` (GET with `?all=1`, POST) and
`/[id]/route.ts` (PATCH, DELETE), each on `withTenantRoute()` +
`requireAdmin()` + `requireApplication()`, the slots routes' shape;
`bookQuoteSchema` (and so `bookRequestSchema`) take `promoCode`,
`quoteSchema` and `createBookingSchema` take `promoId`;
`createPromoSchema` / `updatePromoSchema`. The three quote and request
routes needed no change: they pass the parsed body through.

**Observed:** web tests 58/58 (+2 permission rows); typecheck clean; on the
dev server `/api/t/harbor/promos` is a 401 without a session, and the
public quote for harbor's first room answers `350000` with no code, the
same `350000, discount 0, "No such promo code."` with a wrong code and
with a malformed one, no 500 and no hint which of the two it was.

## Promos, Phase 4: the screens · code done 2026-10-04, on `feat/promos`

**What:** `/t/<slug>/admin/promos` (`promos-screen.tsx`, the slots screen's
shape): the list with range, code or "automatic", value, uses of limit, an
"overlaps another automatic promo" badge (§ 2.5); a form that types pesos
or a percentage and sends an integer (centavos, or hundredths of a
percent, parsed by string); Edit, Retire when used, Delete when not,
"Offer again" for a retired one, "Show retired". The header gains Promos
for `promos:read` (nav test updated). The booking page: a Promo code field
beside Notes; the quote re-asks as it is typed and shows "Promo: <name>
−₱X" before the total, each night's share on its line, or the server's
words when the code does not apply; the receipt shows the stored
discount. The staff form: a Promo picker from the setup payload (active
promos, with "n/limit used"), the automatic promo covering today
pre-selected, the preview showing the discount line, the booking row
naming the promo and its night's share.

**Observed:** typecheck clean (the service-import check too); web tests
58/58 (nav: Promos after Slots for admins and owners, on villa too); on
the dev server `/t/harbor/admin/promos` and `/t/villa/admin/promos` are
200, `/t/northwind/admin/promos` the 404 (no bookings application),
`/t/harbor/book` 200, the setup route 401 without a session. The walk,
Phase 5, is the user's.

## Promos, Phase 5: the walls · done 2026-10-04; the walk is owed to the user

**What:** bookings isolation 16c: B's promo is unlisted to A's `listPromos`,
null to A's `updatePromo`, false to A's `retirePromo` and `deletePromo`,
"No such promo code." to A's customer quoting with B's code, "No such
promo." to A's staff booking with B's promo id, and B's promo is as it
was; **31/31 both ways**. verify 115/116 (the known roles item; 111–116
green). Rooms 45/45. Pipeline isolation both ways. Northwind's prompt
(post-emoji baseline), villa's and harbor's tool definitions byte-identical
(plan Rule 5: no prompt text, no tool text). Battery **56/61**: the known
set (`antecedent`, `rt-leak-2` and `book-for-me-harbor` on this date, the
`leak-2` control and `lang-tagalog-2` flips), `tool 9/9 · price 3/3`.

**Owed to the user, with `pnpm dev` running:** as an owner on
`/t/harbor/admin/promos`, add "Off season" (percent 10, stays from today
for 60 days, no code) and "SUMMER500" (fixed 500, a code, limit 1); see the
"automatic" badge and 0 uses. On `/t/harbor/book`, quote a stay in range:
the Off season line and the lower total appear without a code; type
SUMMER500: the ₱500 line replaces it on the first night; type NOPE: the
server's words, the price unchanged; send a request with SUMMER500: the
receipt shows the discount; a second request with SUMMER500: "has reached
its limit" (the quote says so as you type). On the Bookings screen: the
request row names the promo; the staff form's picker has Off season
pre-selected and shows "0/1 used" for SUMMER500; book a room with it: the
preview's discount line, then the row. Back on Promos: uses 1 of 1; Retire
SUMMER500; Delete is offered only for an unused promo. On
`/t/villa/admin/promos` the page is there; on `/t/northwind/admin/promos`
it is the 404.

## Promos, Phase 6: the record · done 2026-10-04

**What:** D-097 in `decisions.md` (the decision, the why, every number from
Phases 0–5); CLAUDE.md's header gains the promos paragraph, the layout the
page, the screen, `promos.ts` and the new counts (verify 116, isolation
31, rooms 45), the commands their counts; flow.md § 5 the promo routes;
plan/promos.md marked complete with the walk owed. Seven phases in one
day on `feat/promos`, five commits before this one.

## Promos: the walk, and the merge · 2026-10-04

**What:** the user walked Phase 5's five steps on the dev server ("done
testing") and asked for the merge. `feat/promos` fast-forwarded into
`master` at `263e9d7`: seven commits, one per phase, plus the plan's.
Nothing pushed.

## Dashboard, Phase 0: the baseline · done 2026-10-04, on `feat/dashboard`

**What:** every suite on `003ef8b`, § 7's six questions answered with every
recommendation. verify 115/116 (the known item); rooms 45/45; both
isolation suites both ways; tests 13/14/5/99/355/58; typecheck; the
three prompt baselines byte-identical; battery **56/61**, the known set.

**Two battery runs died before the third passed**, on different transient
errors at cases 60 and 57: "fetch failed" reaching the database, then
"JWT expired" inside `bookingsConfig()`. The battery minted each tenant
ONCE at start and a token lives five minutes (D-039), so a slow run could
cross the line; this machine's clock is 1 s from the server's, so drift
is not the reason the earlier ten-minute runs passed, and that question
is left open. `ask()` now reloads the tenant per case, so a fresh token
is minted every case and the run cannot depend on the answer.

**Also written, awaiting the user's SQL run:** `schema-dashboard.sql` (the
19th file: `tenant_dashboard()`, security invoker, refusing a non-member,
money for admins only, every bucket in the tenant's day;
`platform_dashboard()`, the eleventh definer, counts only), the typed
`Functions`, verify 117–118.

## Dashboard, Phase 1: SQL · done 2026-10-05, on `feat/dashboard`

**What:** `packages/db/sql/schema-dashboard.sql` (the 19th file, run by the
user): `tenant_dashboard(p_tenant_id, p_days)`, security invoker, refusing
a caller that is not a member, `money` null unless admin, every bucket in
the tenant's day, a stay counted as one request; `platform_dashboard()`,
the eleventh definer, counts only. The typed `Functions`; verify 117–118.

**Observed:** verify **117/118** (the known roles item). 117: a chat token
`42501`; the staff member's counts equal the rows just seeded
(`1/1/1/1`, 30 buckets, one member per role); money `null` for staff, an
object with `pending: 0` and `perWeek` for the owner; another tenant's id
`42501`. 118: the super user's strip lists 6 tenants with exactly the
eleven count columns, this probe `members 3 · conversations 1 · refusals
1 · open 1 · pending 0`; a tenant token `42501`. Two things were mine to
fix first: the block sat after checks 107–108 (which promote and delete
members), so the role counts and the money gate could not hold, and the
probe already had the bookings application (23505, now tolerated). The
block now sits after the super row exists and before any role changes.

**One SQL nit, fixed in the file and OWED a re-run:** `perDay[].day` and
`stays.perWeek[].weekOf` came back as timestamps (`generate_series` over
an interval); the file now casts both to `date`. verify did not assert
the format, so it passed either way; Phase 2's parser normalises to
`YYYY-MM-DD` and will not care, but the database should match the file.

## Dashboard, Phase 2: `@rag/pipeline` · done 2026-10-05, on `feat/dashboard`

**What:** `dashboard.ts`: `TenantDashboard` and `PlatformPulse` as typed
shapes over the two functions; `parseTenantDashboard()` names every key,
keeps the function's nulls (no bookings, no occupancy, no money for
staff), normalises the bucket dates to `YYYY-MM-DD` whether the database
sends dates or timestamps, and never throws on a shape it does not
expect; `dashboardDays()` clamps 7–90, default 30; `tenantDashboard()` and
`platformDashboard()` call the rpcs and map a refusal through
`fromPostgrest()` (42501 → 403). Exported from the package.

**Observed:** pipeline tests **359/359** (+4: the parse against verify
117's shape with timestamp buckets, the nulls, an empty object, the
clamp); typecheck. Pipeline isolation gains 22 and 23: a platform token
asking for villa's page gets the function's own refusal as a 403 (RLS
only); villa's and harbor's open-unanswered and document counts each
equal their own service-role truth (`310/310 · 8/8`, `16/16 · 1/1`) and
differ from each other, both ways. The first run's "truth" query was
mine to fix: a head-only count cannot filter on an embedded relation.

## Dashboard, Phase 3: routes and permissions · done 2026-10-05, on `feat/dashboard`

**What:** `dashboard:read` for every member (STAFF; the test's Postgres row
says why: the function refuses a non-member itself and withholds money
from a staff role); `GET /api/t/[tenant]/dashboard?days=` on
`withTenantRoute()` + `requireAdmin(…, 'dashboard:read')`, no application
required (a tenant without bookings gets `bookings: null`);
`GET /api/platform/dashboard` on `withPlatformRoute()`.

**Observed:** web tests 59/59 (+1 permission row); typecheck; on the dev
server the tenant route is 401 without a session, the platform route 401,
an unknown tenant 404.

## Dashboard, Phase 4: the screens · done 2026-10-05, on `feat/dashboard`

**What:** `bar-chart.tsx`, one `BarChart` (inline SVG: one `<path>` per
bar flat on a zero baseline with a rounded top, a 2 px gap, the value on
the peak and the last bar only, every bar answering on hover through a
`<title>`, text in the ink tokens and the bars in the tenant's accent, a
`visually-hidden` table of the same rows) and a `SplitBar` for web-vs-staff;
no library, and nothing in it computes a figure. `dashboard-screen.tsx`
draws the ONE JSON: Needs attention (four counts, each a link to the screen
that clears it), Today with the next 7 days' confirmed check-ins, Chat with
conversations per day, Knowledge base + Team, Bookings with the split bar and
stays per week, Occupancy (per_room only), Promos, Revenue (only when the
function sent `money`). A 7 / 30 / 90 toggle re-asks the route. The page
(S-11) is the slots page's shape; Dashboard is the FIRST staff link
(§ 7 q1), `/admin` keeps its URL; the Pulse strip on `/platform` is a
counts-only table of live tenants with archived ones folded, drawn in the
reply table's CSS so names sit left and counts right.

**Observed:** web tests **59/59** (the nav expectations gained Dashboard
first for staff, admin and owner on every tenant); typecheck clean;
`plan/dashboard-phase4-walk.mjs` **14/14** against `pnpm dev`, with two
throwaway users it deletes: harbor as STAFF 200 with `money: null`, 30
`perDay` rows by default, calendar-date buckets (`2026-09-06`,
`2026-09-01`), occupancy present (2.5 %, 4 active rooms); `?days=7` → 7
rows; `?days=500` → 90 (the clamp, plan § 4.2; the walk's first version
expected a 400 and was wrong, not the route); a harbor cookie on villa's
route 401; harbor as ADMIN with `money` (confirmed 0 in the window, 5
weekly buckets) and 2 promos listed; villa 200 with `occupancy: null`;
northwind 200 with `bookings: null`, 1 document, 0 owners; the three pages
200. Without a session the pages render the login form and the routes
401; an unknown slug 404.

**What it avoided:** every number on the page is the function's; the
screen never divides (the refusal rate and the occupancy percent arrive
computed) and never adds (the window's counts are separate keys). The
stray `components_placeholder_do_not_use.txt` a mis-aimed write left at
the repo root was deleted before anything was staged.

## Dashboard, Phase 5: the suites · done 2026-10-05, on `feat/dashboard`

**Observed:** verify **117/118** (the one failure is the pre-existing
roles check on villa's staff member, open in status.md since tenant
management); rooms **45/45**; bookings isolation **31/31** on tokens and
**31/31** on filters alone; pipeline isolation **23/23** on tokens and
**21/21** on filters alone (22 is RLS-only, like 21); `prompt-snapshot`
byte-identical to `northwind-prompt-post-emoji.txt`, villa's definitions
to `villa-tools-post-villa-prices.txt`, harbor's to
`harbor-tools-tables-phase0.txt` (`diff --strip-trailing-cr`, nothing
printed). The battery once: **54/61**, `original 8/10 · tool 9/9 · lang
9/10 · date 11/11 · rooms 10/13 · book 4/5 · price 3/3`.

**The battery, read:** `antecedent`, `leak-2`, `rt-leak-2`,
`book-for-me-harbor` and `lang-tagalog-2` are the known set (Phase 0 had
the same five plus `lang-followup`, which passed this time). `rt-price`
and `rt-standard` are new and held **3 of 3** each on repeat, so not a
flip. Their `why:` says `quotes it: false` with the tool's row present
(Garden Room ₱3,500.00; Family Room ₱6,000.00) and `[query] dates:` shows
the pre-check ran (`date_from 2026-10-20`), so neither trap 18 nor the
prompt. The reply says "On 20 October 2026, a weekday, the Garden Room is
taken" and tables the two open rooms. It is right: harbor holds two
CONFIRMED staff bookings on 2026-10-20, #926 (Garden Room) and #927
(Family Room), made by the user on 2026-09-27 during a walk, and the
battery's "free weekday" is computed from today (`H_WEEKDAY`, now
2026-10-20). On 2026-10-04 it was a different date. This is trap 24's
date-driven kind, with the user's data as the cause; nothing in this
branch touched the prompt, the tools or a query the chat makes, and the
three baselines say so. Not deleted: they are the user's rows. The
battery will pass those two cases again when today moves past them, or
if the user clears those two bookings.

## Dashboard, Phase 6: the record · done 2026-10-05, on `feat/dashboard`

**What:** D-098 in decisions.md (the decision, the user's words, the two
deviations from the plan's text, every measured value); CLAUDE.md's
header paragraph, the layout lines (the page, the two components,
`dashboard.ts`, the walk script, 19 sql files, verify 118, pipeline
isolation 23/21), the commands, and rule 8, where `platform_dashboard`
is the eleventh definer function and `tenant_dashboard` is named as the
invoker one; flow.md § 5 gains the three routes and "every role the
dashboard"; the plan's status line says Phases 0–6 done and the walk
owed. Nothing in the chat, the prompts or the tools changed in this
plan, and the three baselines were identical at Phase 0 and Phase 5.

## Staff clash, Phase 0: baseline · done 2026-10-05, on `feat/staff-clash` (from `feat/dashboard`'s head, `5077028`)

**What:** the plan (`plan/staff-clash.md`), its four questions answered
with every recommendation taken; q3's "merge the dashboard first" is the
user's merge to make, so the branch starts from the dashboard's head and
merges after it. Every suite on the branch's first commit, and the trigger
file (`sql/schema-taken-span.sql`, the 20th) written so Phase 1 can start
with the user's run.

**Observed:** rooms **45/45**; bookings isolation **31/31** on tokens and
**31/31** on filters alone; verify **117/118** (the roles check open since
tenant management); tests **59** (web), **99** (bookings), **359**
(pipeline); `prompt-snapshot` and both tool definitions byte-identical to
their baselines. The battery was not run: nothing in this plan touches a
prompt, a tool or an availability read, and Phase 3 runs it once as the
proof. After the user ran the file, a service-role pending insert on
harbor's confirmed 2026-10-20 Garden Room night was refused with
`23P01: taken on 2026-10-20: Garden Room is already confirmed for that
slot`, and rooms was still 45/45 under the trigger: no existing check
inserts a pending row on a confirmed night, because check 26's "late"
request is already refused up front by the package (wall 1), which the
trigger now backs (wall 2).

## Staff clash, Phase 1: SQL · done 2026-10-05, on `feat/staff-clash`

**What:** `sql/schema-taken-span.sql`, the 20th file, run by the user: one
BEFORE INSERT trigger, `bookings_pending_not_taken`, that refuses a
`pending` row whose unit and span overlap a `confirmed` row of the same
tenant, with `23P01` (the exclusion constraint's own code, so every map
holds) and words naming the date and the unit. Named to fire after
`bookings_compute_during` (name order), `search_path = ''`, every name
qualified; a null span is refused rather than passed vacuously. Two rooms
checks.

**Observed:** rooms **47/47**. Check 4d, on the probe tenant: two pending
bookings on the same Garden Room night both created (Rule 3), the first
confirmed; then a RAW pending insert on the staff token refused `23P01
"taken on 2026-11-24: Garden Room is already confirmed for that slot"`
(wall 2 alone, the words asserted exactly); the same through
`createBookings()` a `BookingConflictError`; a Family + Garden group a
`BookingConflictError` with Family's rows `0 → 0` (one statement, § 2.3);
a CONFIRMED insert on that night still the constraint's
`BookingConflictError`; the second pending still `pending` (Phase 2's
`clash` row). Check 26b: `request_booking()` called directly on the chat
token for the nights confirmed in 26 was refused `23P01 "That date is no
longer available"` with rows `4 → 4`.

**Learned:** the first run of 26b expected the trigger's words and got
the function's: `request_booking()` already checks confirmed rows itself
(schema-customer-booking.sql, "no longer available") BEFORE it inserts,
so the customer's door was SQL-guarded all along and the trigger stands
behind that check. The staff door had no SQL check; the trigger is its
wall 2. Recorded in the plan under Rule 2. Before the SQL ran, rooms was
45/45; after it, still 45/45 with no check changed: no existing check
inserts a pending row on a confirmed night, and the fixtures seed
`confirmed`, which the trigger ignores (§ 2.4).

## Staff clash, Phase 2: the package, the route, the screen · done 2026-10-05, on `feat/staff-clash`

**What:** `packages/bookings/src/taken.ts`, the ONE place the trigger's
`23P01` is told apart from the constraint's: `takenError()` passes
"taken on <date>: <unit> is already confirmed for that slot" through as a
`BookingConflictError` (409) with the words kept, and returns null for the
constraint's own text, which still gets `writeError()`'s sentence. The
route needed nothing: `BookingConflictError → 409` was already the map.
`listBookings()` adds `clash` per row, the Requests section's definition
over the rows already loaded (a pending row whose date, unit and slot are
confirmed for another row), with the comment that it names the rows born
before the trigger or in its one-statement window, and is a warning, not
the guard. `BookingSummary.clash`. The Bookings screen: the Requests
section's sentence under such a row, Confirm disabled, Cancel enabled.

**Observed:** bookings tests **102/102** (+3 in `taken.test.ts`: the words
kept with a 409, a unit name with spaces and brackets whole, null for the
constraint's text and for other codes); web tests **59/59**; `pnpm
typecheck` with the service-import check OK. rooms **48/48**, 4e: through
`createBookings()` the message is `"taken on 2026-11-24: Garden Room is
already confirmed for that slot"`; the confirmed insert's is `"That slot
on 2026-11-24 overlaps an existing booking."`; the second pending row's
`clash` is `true`, the confirmed row's `false`. Over HTTP, a throwaway
staff member of harbor posting a booking on the confirmed 2026-10-20
Garden Room night got `409 {"error":"taken on 2026-10-20: Garden Room is
already confirmed for that slot"}`, and the list for that day showed the
two confirmed rows with `clash=false` and no new row.

## Staff clash, Phase 3: the suites · done 2026-10-05, on `feat/staff-clash`

**Observed:** rooms **48/48**; bookings isolation **31/31** on tokens and
**31/31** on filters alone; pipeline isolation **23/23** and **21/21**;
verify **117/118** (the roles check open since tenant management); tests
**59** (web), **102** (bookings), **359** (pipeline); the three baselines
byte-identical. The battery once: **55/61**, `original 8/10 · tool 9/9 ·
lang 10/10 · date 11/11 · rooms 10/13 · book 4/5 · price 3/3`:
`antecedent`, `leak-2`, `rt-leak-2`, `book-for-me-harbor` are the known
set, `lang-tagalog-2` and `lang-followup` passed this run, and
`rt-price`/`rt-standard` are the user's two confirmed bookings on
2026-10-20, the battery's free weekday until today moves past it
(dashboard Phase 5). The trigger did not touch the battery: its fixtures
seed `confirmed`, which the trigger ignores, and `tool 9/9` holds. The
walk is the user's, on harbor's Bookings screen.

## Staff clash, Phase 4: the record · done 2026-10-05, on `feat/staff-clash`

**What:** D-099 in decisions.md (the trigger, the one place its words are
told from the constraint's, the `clash` flag, what stands from D-070 and
D-095, the no-lock window, what Phase 1 learned about the customer door,
every measured value, the user's walk); D-095's cost line amended in
place with a pointer to D-099; CLAUDE.md's header paragraph, 20 sql
files, `taken.ts` in the layout, rooms 48 in the layout and the commands;
flow.md § 5's bookings row (born pending, `clash` on the list, the 409 in
words); the plan's status line. Nothing in the chat, the prompts or the
tools changed in this plan, and the three baselines were identical at
Phase 0 and Phase 3.

## Staff requests, Phase 0: baseline · done 2026-10-05, on `feat/staff-requests` (from `c3c7fa3` on master)

**What:** the plan (`plan/staff-requests.md`), its four questions answered
with every recommendation taken; every suite on the branch's first
commit; the backfill's "before", counted per tenant.

**Observed:** rooms **48/48**; bookings isolation **31/31** on tokens and
**31/31** on filters alone; verify **117/118** (the roles check open since
tenant management); tests **59** (web), **102** (bookings), **359**
(pipeline); `prompt-snapshot` and both tool definitions byte-identical to
their baselines. Rows missing a group or a reference before the file:
villa 5 of 5 (both), harbor 3 without a group and 5 without a reference
(a 2-room staff booking already shared a group), alteza 8 of 15 (both),
northwind none. No battery: nothing in this plan touches a prompt, a tool
or an availability read; Phase 3 runs it once.

## Staff requests, Phase 1: SQL · done 2026-10-05, on `feat/staff-requests`

**What:** `sql/schema-staff-requests.sql`, the 21st file: `booking_reference(
p_tenant_id)`, security definer (the twelfth), the ONE place the shape is
written, three letters of the slug and six of the 30-letter alphabet,
retried while a row of the tenant has the result; a BEFORE INSERT trigger
`bookings_aa_fill_group_and_reference` (named to fire first) that gives a
row its own `group_id` when the insert names none and the group's
`reference` when a row of the same statement already set one, else a new
one; `request_booking()` re-defined with the loop replaced by the call,
everything else byte-for-byte; a counted backfill; grants. The promos
file's `request_booking` step is now guarded on
`to_regprocedure('public.booking_reference(bigint)')`, so re-running it
cannot put the inline loop back (trap 20). `Database` gains the function.
rooms gains 4f.

**Observed:** the FIRST run rolled back whole: the function was absent
afterwards (`PGRST202`) and the counts were unchanged. The cause was my
caller check: the backfill calls `booking_reference()` from the SQL
editor's own session, which carries neither a tenant claim nor
`service_role`, so the function raised and the editor's transaction
undid every step. Fixed by testing `session_user <> 'postgres'`: the
LOGIN role is `authenticator` behind PostgREST and `postgres` in a direct
session, while a definer's `current_user` is always its owner and could
not be used. The second run took: every tenant has **0** rows without a
group or a reference; `booking_reference()` on the service client
answered `HAR-G23UG9`; rooms **49/49**, 4f: the 2-room staff booking of
check 4b carries `ROO-BSWX4Z` on both rows (a BEFORE ROW trigger sees the
rows before it in the same statement, § 2.1 proven on a real insert), and
the three single staff bookings each have a group of their own and
references `ROO-UBAPDW`, `ROO-3BA5MG`, `ROO-27UUWP`, all of the web shape;
check 24's web request still gets its reference from `request_booking()`.

**What it avoided:** a second copy of the alphabet (Rule 1); a group with
N references (§ 2.1); the promos file quietly restoring the old
`request_booking` (§ 2.2).

## Staff requests, Phase 2: the package and the screen · done 2026-10-05, on `feat/staff-requests`

**What:** `listRequests()` drops its `source = 'web'` filter and says
`source` on each stay; `decide()` (confirm and decline) drops the same
filter, so a staff stay is decided by group like a web request, one
statement, the same 409 and closed-date words. `listBookings()` adds
`groupSize` over the loaded rows, because every row has a group now and
"has a group" no longer means several rooms (§ 2.4). The Bookings
screen: the Requests intro says "sent from the booking page, or made here
by staff"; each request row says "by staff" or "from the booking page";
each list row shows `ref HAR-…`, and "group booking" only when
`groupSize > 1`.

**Observed:** bookings tests **102/102**, web **59/59**, `pnpm typecheck`
clean. rooms **50/50**, 4g on the probe: the clashing pending staff
booking of 4d is in `listRequests()` with `source: 'staff'`, `clash:
true` and its reference; `declineRequest()` on its group is `true` and
the row is `cancelled` with the note "Double booked"; a fresh staff
booking on the next day is listed with `clash: false` and
`confirmRequest()` confirms it with the note "Paid". Bookings isolation
**31/31** both ways, check 28 now counting B's web requests by source
(`B list 1 (1 web)`) with A's list still 0. Over HTTP, a throwaway staff
member of harbor got `200` from the requests route with five stays, staff
and web, each with a reference.

**Found by that smoke, owed a re-run:** harbor's 2-room staff booking,
rows #926 and #927, one group, carried `HAR-9KCBC9` and `HAR-KBNJYU`. The
first backfill wrote `set reference = booking_reference(tenant)` inside
the UPDATE, and Postgres evaluates a volatile function in SET once per
row. The fill trigger was right (rooms 4f proved one reference per
2-room insert); only the one-off backfill was wrong, and only groups of
several rows were affected: one group in the whole database. The file now
calls the function into a variable before the update, and a new step 4b
repairs a split group by keeping the reference on its lowest id, printing
how many it found. The Requests list showed that group once, under the
first row's reference, so the screen was right by accident until the
repair runs.

## Staff requests, Phase 3: the suites · done 2026-10-05, on `feat/staff-requests`

**Observed:** rooms **50/50**; bookings isolation **31/31** on tokens and
**31/31** on filters alone; pipeline isolation **23/23** and **21/21**;
verify **117/118** (the roles check open since tenant management); tests
**59** (web), **102** (bookings), **359** (pipeline); the three baselines
byte-identical. The battery once: **53/61**, `original 8/10 · tool 9/9 ·
lang 8/10 · date 11/11 · rooms 10/13 · book 4/5 · price 3/3`: the known
set (`antecedent`, `leak-2`, `rt-leak-2`, `book-for-me-harbor`,
`lang-tagalog-2`, `lang-followup`, the last two the flips CLAUDE.md rule 1
names) and `rt-price`/`rt-standard`, the user's two confirmed bookings on
2026-10-20 (dashboard Phase 5). `tool 9/9`: the fill trigger and the
reference touched nothing the chatbot reads. The walk is the user's.

## Staff requests, Phase 4: the record · done 2026-10-05, on `feat/staff-requests`

**What:** D-100 in decisions.md (the one reference function, the fill
trigger, the backfill and both of its lessons, the Requests section for
every source, what stands from D-070/D-095/D-099, every measured value,
the user's walk); CLAUDE.md's header paragraph, 21 sql files, rooms 50
in the layout and the commands, rule 8's twelfth definer function with
its direct-session admission; flow.md § 5's two requests rows; the plan's
status line. Nothing in the chat, the prompts or the tools changed in
this plan, and the three baselines were identical at Phase 0 and Phase 3.

## Dashboard: "would clash on Confirm" counts competing pendings · done 2026-10-05, on master (D-098 amended)

**What:** the user: "on dashboard on would clash on confirm. it should
already count when 2 or more pending bookings have same room/slot/date."
The `clashing` subquery in `tenant_dashboard()` (`schema-dashboard.sql`,
re-run by the user) now counts a pending stay whose unit and span are
already confirmed OR wanted by another pending stay of a different
group; the screen's caption names both. The list's `clash` flags are
unchanged (they mark where Confirm fails now; D-098's amendment says why).

**Observed:** on harbor, two pending staff stays on the same room, slot
and night, #7230 and #6519 (the user's walk), and the function answers
`clashing: 2, pendingStaff: 2, pendingRequests: 0`: both count, because
confirming either makes the other the 409. Web typecheck clean; the
parser and the type are unchanged (the key kept its name and shape).

## UI refresh, Phase 0: the foundation · done 2026-10-06, on `feat/ui-refresh`

**What:** plan/ui-refresh.md written (eleven phases, five rules, § 7
answered by taking every recommendation), then Phase 0: `globals.css`
split into `app/styles/{tokens,base,chat,screens}.css`; every literal
colour and size replaced by a token; buttons in four kinds (default,
primary, ghost, danger) and a small size, a busy spinner on
`aria-busy`, 40 px targets on a coarse pointer; one rule for every text
control (password, URL and time inputs were unstyled before); a focus
ring on everything; notices with a side bar; `.badge`; dark mode with the
light pin (`pinsLightScheme()`); `components/icons.tsx`. D-101.

**Why it matters:** every later phase builds on these tokens, and a
tenant's accent now reaches hover and focus, which it never did.

**Observed:** the selector diff of the old file against the four new ones
left nothing uncovered; 0 hex values outside `tokens.css`; 74/74/74
screenshots (before, after, after dark) by `plan/ui-refresh-shoot.mjs` on
`next dev --port 3100` (port 3000 belongs to another project on this
machine), its throwaway owner deleted each run (one leaked by a killed
run, found and deleted); villa light in dark mode, harbor dark; tests
65/65; northwind's prompt snapshot identical.

**Trap avoided:** derived tokens declared on `:root` alone would have
ignored every tenant theme, because `var()` in a custom property resolves
where it is declared.

## UI refresh, Phase 1: login, forgot, reset · done 2026-10-06, on `feat/ui-refresh`

**What:** `LoginForm` (the 11 staff screens and the platform) and
`ResetPassword` restyled as one narrow centred card: a full-width button
with a busy state, "Forgot password?" under it, a "Check your email" state
with a check instead of a notice, and a "Password set" state. New shared
pieces in `admin-login.tsx`: `PasswordInput` (show/hide, `aria-pressed`)
and `FormError` (`role="alert"`, focused when it appears). A refused login
clears the password and keeps the email. The reset form shows its two
rules as they are typed ("At least 8 characters", "The passwords match")
and enables its button only when both are met; the server still checks
both. The staff intro says to ask an owner instead of naming a `pnpm`
command.

**Why it matters:** the login is the first thing every member sees, and
the error used to sit unannounced above the buttons.

**Observed:** `plan/ui-refresh-phase1-walk.mjs`, 18/18: Tab order email →
password → Show password → Log in → Forgot password?; the error is
`role=alert` and takes focus ("That email and password do not match a
staff account for this workspace."); the reset token is wiped from the
address bar; 5 characters leave the button off, 12 typed twice turn it
on. No account was made and no email sent: the reset-email request was
fulfilled inside the browser (R-21). Typecheck clean; tests 65/65. The
CDP code moved into `plan/ui-refresh-cdp.mjs`, shared by the walk and the
screenshots.

**Trap avoided:** a crashed run left headless Chrome holding the port, and
on Windows killing the launcher does not stop its children; the helper now
picks a fresh port and kills the whole tree (`taskkill /T`).

## UI refresh, Phase 2: navigation · done 2026-10-06, on `feat/ui-refresh`

**What:** `components/staff-frame.tsx` is the frame of all nine staff
screens. Signed in, it shows a sidebar with the business, the staff links
in four sections (Overview, Content, Bookings, Team; `groupNavItems()` in
`lib/nav-items.ts`, tested), a footer with Chat, Book, the role and Log
out, and a page title row. Below 900 px the sidebar is a drawer behind a
menu button: focus goes in, Tab wraps, Escape or the backdrop closes it,
focus comes back, and the page behind is `inert`. Signed out, the frame is
the old header and `<main>`, so the login card is unchanged. The screens
changed mechanically (`{header}<main>` became `<StaffFrame>`); no state,
fetch or permission moved. The public header is slim: a page's own link is
left out, a signed-in member sees one "Dashboard" link instead of every
staff link, and on a phone "New chat" and "Staff login" are icons whose
words stay for screen readers, so the header is one row (53 px).

**Why it matters:** an owner's header was up to 11 buttons that wrapped on
a phone, and the chat's height was `calc(100vh - 53px)` with the header
inside it, which left a strip under the composer.

**Observed:** `plan/ui-refresh-phase2-walk.mjs`, 20/20 as a throwaway
harbor owner and villa staff member (both deleted): the owner's four
sections in order; the staff member gets Dashboard, Knowledge base,
Unanswered, Bookings and no Team; the composer's bottom is 0 px from the
window's. The first run failed 2 checks, both real bugs: focusing the menu
button BEFORE the render that lifts `inert` is refused, so focus now
returns in an effect after close; and `inert` keeps focus out of the page
but not out of what follows the drawer (the dev-tools button), so Tab now
wraps inside it. Typecheck clean; tests 68/68.

## UI refresh, Phase 3: the chat screen · done 2026-10-06, on `feat/ui-refresh`

**What:** the welcome is the assistant's mark (the tenant's logo, else its
initial), one sentence and the suggested questions (D-089) as two columns
of quiet cards with a chevron (one column on a phone). The visitor's turns
are filled bubbles; the assistant's are text on the page beside its mark,
with no box, at a ~70-character reading width. The composer is one rounded
field with the send arrow inside, off while the field is empty or an answer
is pending; the field itself stays enabled, so the next question can be
typed while an answer streams. Scrolled up while an answer arrives, a "New
messages" button appears instead of the view being pulled down. A failure
is one inline line with an icon and Retry (`role="alert"`). The empty
knowledge base's link lost its inline style (one of the two `style={{}}` in
the app).

**Why it matters:** the chat is the page every visitor sees; it read as a
form with a box around every answer.

**Observed:** `plan/ui-refresh-phase3-walk.mjs`, 18/18. The chat route was
answered inside the browser in the server's own SSE format (meta, delta,
done, error), so the walk is repeatable and free; a reply can be held,
which is how "scrolled up during an answer" was reproduced (the view stayed
at scrollTop 0 and the button appeared). Retry left the user-turn count
unchanged; a broken stream kept "The pool opens at" with the error under
it; ten lines showed 156 px of 247. `--real` sent one real question to
northwind and drew the real stream (the tenant's refusal, as its documents
have no returns policy). The first run's two failures were the walk's own:
the last width's broken-stream reply answered the next width's first
question; each width now starts from the plain answer. Typecheck clean;
tests 68/68.

## UI refresh, Phase 4: what a reply contains · done 2026-10-06, on `feat/ui-refresh`

**What:** tables lose their vertical rules and get a rounded frame and
roomier rows, keeping the tinted header and stripes the user chose
(plan/tables.md); on a phone the frame goes, since each row is already a
card. Room cards: photo on top, the name as a title without a tinted bar,
a quiet label/value list. The lightbox is a real modal: `aria-modal`,
focus on Close when it opens and back on the photo when it closes, a fade
(none with reduced motion), and a swipe on a phone with pointer events
(40 px), no library; its icons are the shared ones. Sources: a quiet
"N sources" line with an icon and a turning chevron, opening into cards
whose score is a `<meter>` beside the three-decimal number, chunk text in
the reading face, not monospace. "No matching chunks" is a plain line,
not a `<details>` with nothing in it. The availability evidence shares the
source cards' style and stays open (rule 7).

**Why it matters:** these are what make an answer checkable (D-012,
D-037); they looked like debug output.

**Observed:** `plan/ui-refresh-phase4-walk.mjs`, 17/17 on the first run:
the table's second column has `border-left-width: 0px`; at 375 px every
price cell sits inside the screen; the evidence is visible without a click
and not inside a `<details>`; ArrowRight gave "2 / 3", a 200 px drag left
"3 / 3", Escape returned focus to the photo button; "searched for: rooms
open saturday" still shows (D-016). Typecheck clean; tests 68/68, the
exact-HTML reply tests unchanged.

## UI refresh, Phase 5: the customer booking page · done 2026-10-06, on `feat/ui-refresh`

**What:** S-6 is three numbered sections (1 Your stay, 2 Guests or Rooms
and guests, 3 Your details) and, beside them on a desktop, a summary card
that stays in view: the stay in words, the server's price lines and total,
and Send. While a price is being asked the summary shows a shimmering
placeholder, never the previous figure (a new `quotePending` state; the
quote request itself is unchanged). The promo field opens from "Have a
promo code?" and says beside itself whether the code applied, in the
server's words. Room picks are cards with the name and its terms on two
lines. The receipt leads with the reference in a dashed box with Copy,
then the not-a-confirmation warning, the lines, and "What happens next"
as three numbered steps (the tenant's own instructions still follow).

**Why it matters:** the page that takes a customer's request; its price
used to appear and vanish between the fields.

**Observed:** `plan/ui-refresh-phase5-walk.mjs`, 14/14: the placeholder
appeared within 1 s of the date changing; the first open date for Garden
Room was 2026-11-04 at ₱3,500.00, from the real quote; "NOPE-WALK" got
"No such promo code." beside the field; the clipboard held HAR-WALK5Z
after Copy; villa's section 2 reads "2 Guests" and priced 10 guests at
₱16,000.00. The request was fulfilled inside the browser: 0 bookings
named "Walk Five" afterwards. The staff Bookings form shares the room-pick
cards and still renders (screenshot). Typecheck clean; tests 68/68.

## UI refresh, Phase 6: the dashboard · done 2026-10-06, on `feat/ui-refresh`

**What:** the to-dos lead as tiles that are links (Requests waiting, Staff
bookings unconfirmed, Would clash on Confirm with its reason underneath,
Unanswered questions); a count that needs eyes is red WITH an alert icon.
The window is a segmented control (`aria-pressed`), a reusable `.segmented`
in base.css. The bar chart is drawn at its real pixel width (a
ResizeObserver) instead of `preserveAspectRatio="none"`, which had stretched
every label sideways; bars are at most 48 px; the hovered bar stays and the
rest recede, with a readout, value first. The same readout works by
keyboard: the chart is one tab stop, ← → Home End step, a live region says
each bar. The split bar's two parts are 2 px apart.

**Why it matters:** the dashboard is every member's first page; its
charts' text was distorted at every width but one.

**Observed:** `plan/ui-refresh-phase6-walk.mjs`, 13/13: the tiles read
0, 1, 1 and 16 for harbor, each linking to bookings or unanswered; the
four charts' SVG widths equal their containers (390, 846, 846, 846 px), no
`preserveAspectRatio`; the keyboard read "6 Oct: 0", then "5 Oct: 66",
then "7 Sept: 0"; staff see no Revenue; northwind gets one tile. The
dataviz validator: #2563eb on #ffffff and #3b82f6 on #18181b pass every
check; villa's #0f766e fails the chroma floor only (kept, see the plan).

**Trap found:** the screenshots showed harbor's phone dashboard 453 px
wide. A probe found the chart's hidden table: a `<table>` ignores
`width: 1px` and sizes to its content (420 px), and once the chart became
`position: relative` it stuck out of the card. Wrapped in a clipped
`<div>`, the page is 375 px. The walk had checked the width on northwind
only; it now checks every dashboard it opens.

## UI refresh, Phase 7: the bookings screen · done 2026-10-06, on `feat/ui-refresh`

**What:** the three `window.prompt`s of D-096 (cancel, confirm a staff
booking, confirm or decline a request) are one dialog
(`components/dialogs.tsx`, `useConfirmDialog`): a title, who and what, an
optional note, Back (or "Keep it") and the action, filled red when it
destroys. It answers as the prompt did, a string or null, so each caller
changed one line and no request changed. "New booking" is a button beside
the page title (`StaffFrame`'s new `actions`) that opens the form in a
side `Drawer`, which stays mounted, so what was typed survives closing it;
a refusal is said inside it too, and success closes it. Rows carry badges:
the reference, Web or By staff, Pending, Cancelled, Clash or Closed date
(with an icon). The list's bookings can be narrowed to Pending, Confirmed
or Cancelled, on screen only.

**Why it matters:** the decisions are the screen's work; a browser prompt
could not say what was being decided, or which button was destructive.

**Observed:** `plan/ui-refresh-phase7-walk.mjs`, 15/15 as a throwaway
harbor owner: Escape on Decline sent nothing and returned focus to Decline;
Decline with "walk7: dates no longer wanted" sent exactly one PATCH with
`{action: 'decline', note: …}`; "Keep it" sent nothing; the drawer kept
"Walk Seven" through Escape and reopening, showed the real quote
(₱3,150.00 with the automatic promo) and sent one POST with the room and 2
guests; Cancelled showed 2 of 5 rows. Both writes were answered inside the
browser: HAR-4YXGRU still pending, 0 "Walk Seven" rows. The first run's
three failures: two were the walk's (harbor's Day Tour has no rate; the
drawer said so in the server's words), one was real: the range controls
did not wrap and made the phone page 569 px; they wrap now (375 px).

## UI refresh, Phase 8: knowledge base and unanswered · done 2026-10-06, on `feat/ui-refresh`

**What:** the knowledge base's form moved into the Phase 7 `Drawer`,
opened by "Add a document" beside the page title or by a row's Edit;
closing it abandons an edit but keeps a new document's draft. The editor
is tall and in the reading face; its count reads "55 / 100,000 characters"
and turns red (and the field `aria-invalid`) past the limit. A document's
title is a button with a turning chevron (`aria-expanded`), so the keyboard
opens its chunks; ✎ and 🗑 are labelled icons; Delete asks in the dialog,
naming the document and its chunks. Unanswered: Open and Resolved are a
segmented control; each question says when it was asked; "Mark resolved"
has an icon and a busy state; an empty Open tab is a check and "Nothing
unanswered".

**Why it matters:** the knowledge base is what the assistant knows; its
title row could not be opened from a keyboard, and its buttons were emoji
with no name for a screen reader.

**Observed:** `plan/ui-refresh-phase8-walk.mjs`, 17/17 as a northwind
admin, a northwind staff member and a harbor admin: 100,001 characters
turned the count red; Add sent one POST and closed the drawer; Edit loaded
the handbook and closing it freed the row; "Keep it" sent nothing, Delete
one DELETE (`/documents/37`); staff got no Add, Edit or Delete; Mark
resolved sent one PUT and the row count went 16 → 15. All 4 writes were
caught in the browser: afterwards document 37 exists, no "Walk Eight
Policy", no resolution in the last 30 minutes. A translucent drawer in one
screenshot was measured, not guessed at: opacity 0 → 0.94 at 100 ms → 1
at 400 ms, the fade-in caught mid-way; the probe also showed the drawer's
footer wrapping its main button alone onto a line, now fixed.

## UI refresh, Phase 9: rooms, holidays, slots, promos, members, the platform · done 2026-10-06, on `feat/ui-refresh`

**What:** the nine remaining browser confirms (two on Rooms, one on
Holidays, two on Slots, two on Promos, one in the members panel, two in
the tenant form) are the Phase 7 dialog; none is left in the app. Slots,
promos, holidays and new rooms are added and edited in the drawer, opened
from the page's action. One list row (`.list-row`) for slots, promos and
holidays; a promo's value is a badge in words ("10 % off"); holidays are
grouped by month with Holiday, Peak and Closed badges; retired slots fold
under "Retired (n)". Rooms: Retired and "No rate yet" badges, photo
controls as labelled icons, and a dashed tile that takes a dropped photo
as well as a chosen one (same resize, same route). Members and the
platform's tenants are rows with an initial. The tenant form checks the
colours' contrast as they are typed (`contrastProblems()`, four pairs
against WCAG AA 4.5:1, five new tests) and names any pair that fails.

**Why it matters:** these are the screens owners use least often, which
is where an unexplained browser prompt costs most.

**Observed:** `plan/ui-refresh-phase9-walk.mjs`, 24/24: every drawer
opens and closes; every destructive action asks, and Back sent nothing;
a 64×48 PNG dropped on Garden Room's tile was resized and sent as one POST
to `/accommodations/125/images` (caught; the room still has 2 photos);
harbor's colours pass, and `#ffd400` typed as its accent produced "White
button text on the accent is 1.x:1"; every screen 375 px on a phone.
Tests 73/73; typecheck clean.

**Found, not planned:** the platform form's fields were tiny unstyled
boxes. They are `<input>`s with no `type`, and Phase 0's control selector
listed types only, so every typeless input in the app (the slot name, the
promo fields, the tenant form) had been unstyled since Phase 0; the Phase 0
screenshots did not catch it. `input:not([type])` is in the selector now.
The theme preview had also inherited `.tenant-root`'s `min-height: 100vh`.

## UI refresh, Phase 10 (in progress): the accessibility audit, first pass · 2026-10-06, on `feat/ui-refresh`, uncommitted

**What:** `plan/ui-refresh-a11y.mjs` runs axe-core 4.14.0 (unpacked into
the git-ignored `plan/ui-refresh/axe/`, not a dependency) on every public,
staff and platform screen, light and dark, 1280 and 375 px, plus an open
drawer and an open dialog: 160 page states, every write caught in the
browser, two throwaway users deleted after.

**Observed, first run:** 5 rules failed: color-contrast (serious, 758
nodes on 89 states; villa's muted text #747476 on #faf7f2 = 4.36:1),
scrollable-region-focusable (serious, the platform's Pulse table),
landmark-one-main (the chat had no `<main>`), region (100 nodes), and
page-has-heading-one (28 states: exactly the 404 pages the audit visits,
7 × 2 widths × 2 schemes). Fixed: `--muted` to 68 % ink, text off
`--faint`, an h1 on the 404, the Pulse table a focusable named region,
the chat's message list a `<main>`.

**Observed, second run:** 2 rules left: color-contrast on status text
over its own tint (#15803d on #e8f2ec = 4.38:1, 504 nodes) and region
(72 nodes, the chat's composer label and something on every signed-in
staff page). Stopped here at the user's request; status.md has the next
steps.

## UI refresh, Phase 10 (finished): the audit clean, zoom and motion walked, the bundle clean · 2026-10-08, on `feat/ui-refresh`

**What:** the third and fourth axe runs, after these fixes. The light
`--ok`/`--warn` are green-800 and amber-800 (#166534, #92400e). The
chat's composer is a named `<section>` landmark. The phone's staff top
bar is `role="banner"`; a bare `<header>` would have taken the public
header's styles. Cancelled bookings and retired rooms are dimmed by
colour and a surface tint, not opacity. And three new derived tokens:
`--accent-fill`, `--accent-fill-hover` and `--danger-fill`, under every
filled control with white text (primary buttons, the solid danger
button, the visitor's bubble, the photo link's hover).
`plan/ui-refresh-phase10-walk.mjs` walks 200 % zoom and reduced motion.

**Why it matters:** the dark-mode fill was the last real failure. White
on the dark accent #3b82f6 is 3.68:1, and on the dark danger #f87171 it
is under 4.5:1 too. So every primary button and every chat bubble in
dark mode failed AA for every tenant that follows the system (harbor,
northwind, the platform). Mixing the hover toward `--ink` made it worse
in the dark (3.08:1), because ink is light there. The fill is darkened
toward black in dark mode only: 72 % gives white 6.32:1 on the default
blue, 4.98:1 on the dark danger, and 8.66:1 on villa's teal. A tenant's
accent keeps its hue. A pinned-light subtree keeps the plain accent.

**Observed:** axe, third run: 4 rules, contrast down from 504 nodes to
89 (dark fills and opacity-dimmed rows), plus region on the 375 px top
bar. Two one-off rules (html-has-lang, landmark-one-main on 2 states at
375 px) did not recur. **Fourth run: 160 page states, 0 violations.**
Walk: 36 pages at 200 % zoom (640 CSS px at 2×), none scrolls sideways,
every heading on screen. Reduced motion: 0 running animations and 0
transitions with a drawer open, a dialog open and on the chat. The
positive twin, the chat WITHOUT the preference, has 6 elements with a
transition, so the zero is the preference's doing (trap 12). 40/40.
Typecheck clean; tests 13+14+102+359+5+73. The prompt snapshot and both
tool-definition baselines are byte-identical. `pnpm build` passed; the
bundle grep printed nothing, and none of the four keys' values is in
the 81 files of `.next/static`. bookings isolation 31/31 both ways;
rooms 50/50; verify 117/118, the known open item (villa's staff member).

**Owed:** `pnpm eval` and `@rag/pipeline isolation` (both ways). Both
stopped at the first embedding call with "OpenAI rejected the API key
(HTTP 401): Your API key has been invalidated." The 6 isolation checks
that ran before it passed. No pipeline code moved in Phase 10, and the
baselines are identical, so nothing here can change their result. They
run once the key in `.env` is replaced.

**Trap met:** on Windows, stopping the background shell that ran `next
dev` did not stop Next itself. The server kept port 3100 and answered
nothing, a curl hung on it, and the build behind the curl never
started (so trap 16 did not bite). Stop the `start-server.js` process by
its PID, and check the port is free before building.

## UI components, Phase 0: the prerequisite and the baseline · 2026-10-08, on `feat/ui-refresh`

**What:** `plan/ui-components.md`, an audit of the UI after the refresh
and a plan of eight phases; § 5 answered (every recommendation taken).
ui-refresh Phase 10 finished and committed first (`09aed2f`), because
every phase here edits the same screens. Then 74 screenshots light and
74 dark into `plan/ui-refresh/components-0/before{,-dark}/`.

**Why it matters:** the audit found the dialog and drawer already
everywhere (no `window.confirm` left), so the plan is what they do NOT
cover: action feedback that lands off-screen (8 screens, 68 `setNotice`
calls), a failed load that reads like a slow one (11 screens), empty
lists with no button, 200 unanswered questions with no search, one long
platform form, and reasons hidden in `title`.

**Observed:** both screenshot runs 74/74, throwaway users deleted; harbor
Promos at 1280 px checked by eye (rendered, not a 500).

## UI components, Phase 1: the toast · 2026-10-08, on `feat/ui-refresh`

**What:** `components/toast.tsx` (`useNotice()`, `notify()`, `<Toaster />`)
and `lib/toast.ts` (the queue's rules, tested). Eight screens moved off
their page-top notice: knowledge base, bookings, rooms, holidays, slots,
promos, the members panel and the tenant form. `useNotice()` keeps the
`setNotice()` signature, and decides where a message goes. A success is a
toast that leaves after 5 s, paused while hovered or focused. An error
while the drawer is open stays in the drawer. Any other error is a toast
that stays until closed (role alert). The queue is one per tab, and
`StaffFrame` and the platform screen each render the page's one region.
The region is a `popover="manual"` element, so it sits in the top layer.

**Why it matters:** before, a row action at the bottom of a page said
"Deleted …" at the top, off-screen, and an open drawer hid the page's
notice altogether. That is why five drawers repeated the error. Now the
words land where the person is looking, and the drawer copy is the ONLY
place a form's refusal is said.

**Observed:** `plan/ui-components-phase1-walk.mjs`, 20/20. "Deleted "Off
season 2"." showed at 836–884 px of a 900 px window, was gone after 5 s.
A 409 stayed after 6 s, Tab reached its Dismiss button, and Enter closed
it. A 409 inside the open drawer was said in the drawer and NOT as a
toast. "Declined HAR-4YXGRU …" appeared as a toast. On a phone the toast
spans 16–359 px of 375, bottom 804 of 812. axe on both kinds, light and
dark: none. The platform has one region with the form and the members
panel. Every write was caught; both promos and HAR-4YXGRU were unchanged.
Full audit: 160 page states, still 0 violations. Typecheck clean; web
tests 79/79 (6 new).

**Found, not planned:** deleting a document said nothing; it now says
"Deleted "…" and its N chunks." The tenant form said nothing on create,
since it is replaced at once; a toast outlives it, so it says "Created."

**Trap met:** the walk's Enter key did nothing on the focused Dismiss
button. CDP's `keyDown` without `text: "\r"` does not press a button, which
a real keyboard does. The helper's `key()` sends no text, so a walk that
presses Enter on a button has to send its own.

**Also measured, the owed Phase 10 suites, once the new OpenAI key was
in:** pipeline isolation 23/23, filters-only 21/21. `pnpm eval` 55/61,
with the same six failing on every repeat (book-for-me ×3, leak-2 ×3,
tool-open ×2, lang-tagalog-2 ×2), so these are not flips:
- `antecedent`: the known limit (D-017).
- `tool-open` and `book-for-me`: the battery's "free" date is today + 14,
  which is 22 October today. A real confirmed staff booking holds villa's
  Overnight on 22 October (VIL-FJK939, "Code Lucas", made 2026-09-27). The
  tool says taken, and the replies say taken, correctly. This is the data,
  not the prompt (trap 24's "flips with the DATE").
- `book-for-me-harbor`: the room was open, and the model asked the guest
  to "confirm" instead of naming the page. This is the date-dependent case
  trap 24 names.
- `leak-2`: northwind refused correctly; the villa CONTROL refused too.
  This is the identical-prompt flip trap 24 records.
- `lang-tagalog-2`: the facts were right, but in English (en-share 0.89 to
  0.90), not Taglish.
No pipeline code or prompt text moved on this branch, and the three
baselines are byte-identical, so nothing was reworded.

## UI components, Phases 2–7: load and empty states, search, tabs, tooltips, the record · 2026-10-08, on `feat/ui-refresh`

**What:** four components after the toast (D-102):
- `load-state.tsx`: 14 load states on 11 screens, and 7 empty states.
- `list-search.tsx` with `lib/search.ts`: Unanswered, and the knowledge base
  past 8 documents.
- `tabs.tsx`: the platform tenant form.
- `tooltip.tsx`: 11 icon buttons, the Bookings chips, the sources badge.
At the user's word, no `pnpm eval` and no full axe audit per phase: each
phase got typecheck, tests and its own walk.

**Why it matters:**
- A failed load used to read "Loading…"-grey with no way out. Now it is an
  alert in the server's words with Retry.
- An empty list now offers its add button, and only to a role that may use
  it.
- 200 questions can be searched.
- The tenant form is four short tabs instead of one long page.
- No reason is left in a native `title` that only a mouse sees.

**Observed:** walks 44/44 (Phases 2–3: every harbor list and the platform's,
held, failed, retried, emptied), 14/14 (Phase 4: "parking" left 3 of
harbor's 16 real open questions; 60 and 200 made-up questions, "199 of 200
loaded match"), 9/9 (Phase 5: a typed colour survived a visit to Members;
Save posted the same seven keys), 12/12 (Phase 6: Tab shows a tip, Escape
hides it, the pointer can rest on it; no `title` on seven staff screens).
Every write was caught in the browser. Typecheck clean; tests
13+14+102+359+5+85.

**Deviations, each with its reason in plan/ui-components.md:**
- Unanswered keeps its own good-news empty state.
- The tenant tabs keep no URL hash: a reload lands on the tenant list.
- Booking chips get a legend, not 112 Tab stops.

**Found, not planned:**
- "Mark resolved" said nothing, and its error was a banner; both are
  toasts now.
- A source chunk opened only on a mouse click; it has a "Show all" button
  now.
- Three loads were anonymous code (two setups, the chunks); they are named
  functions, so Retry can call them.

---

## 2026-10-09 — the chat stops offering "Staff login"

The chat is the visitor's page; a staff link there was an invitation to
the wrong audience. `TenantNav` now draws "Staff login" on the book and
reset pages only (`offerLogin`). Nothing about the session changed: a
signed-in member on the chat still gets one Dashboard link and Log out,
and `/t/<slug>/admin` still shows its own login card. The Phase 2 walk's
5c asserted the old link, so it now asserts no `/admin` link in the chat
header. Observed: `tsc --noEmit` in apps/web exit 0; the walk was not
re-run this session.

---

## 2026-10-09 — the dashboard is where /admin lands

D-098's q1 had kept `/admin` as the knowledge base for its bookmarks; the
user reversed it. `/admin` is now a server redirect to `/admin/dashboard`,
after `getTenant()`, so an unknown or archived tenant still gets "No such
workspace" (404) rather than a redirect that hints the slug pattern; the
knowledge base is `/admin/documents`. Signed-out visitors to `/admin` see
the dashboard's login card, the same form, so the login entry point did
not move.

Caught before running: the dashboard's "documents" tile linked to `base`,
the bare `/admin`, and would have redirected back to the dashboard; it
names `/documents` now. The Phase 2-3 walk's page label stripped the
`/admin` prefix, which would have printed full paths once the prefix
changed; it names the knowledge base explicitly.

Observed on `pnpm dev`: 307 to `/t/villa/admin/dashboard`; `/admin/documents`
200; `/t/no-such-tenant/admin` 404. `tsc --noEmit` exit 0; vitest 85/85.

---

## 2026-10-09 — resolve several unanswered questions at once

S-4 rows have a checkbox, and a bar above them ("Select all shown", "N
selected", "Mark N resolved" or "Reopen N", "Clear selection"). The set
goes to `unanswered/resolutions` in ONE request, not N calls to the
one-row route: one select checks every id is this tenant's refusal, one
upsert writes them, so a partial failure cannot leave half the set
resolved. The answer lists the ids that changed and the toast counts any
it could not; an id of another tenant is just absent (rule 6: no
per-id 404 to enumerate with). The selection is of the rows on screen and
clears on a tab change, a reload or a new search, so a hidden row is never
resolved by surprise.

Observed (dev, harbor, a throwaway STAFF member, the lowest role allowed):
PUT `[10424, 10600, 999999999, 922]` (922 is villa's) answered
`{"resolved":[10424,10600]}` and villa's 922 had 0 resolution rows; the
DELETE reopened the same two and the Open list matched the start; an empty
set gave "Choose at least one question", 201 ids "At most 200 questions at
once". In the browser the two-row click made exactly 1 request, select-all
ticked all 14 shown, and harbor ended with 0 resolutions on the two.
Screenshots: `plan/ui-refresh/unanswered-bulk/`.

## 2026-10-10 — Manage booking: guests find, pay and change their stay; staff verify (D-104–D-109)

**What:** `plan/manage-booking.md`, Phases 0–6 and 8's checks, on
`feat/manage-booking` (it supersedes the on-hold `plan/payments.md`). A
public Manage booking page (S-13) where a guest finds a stay by reference +
email or phone; payment settings per tenant; proof of payment to a private
bucket; a staff Payments screen (S-14) to verify or reject proofs, record
refunds, decide change requests and set the policy; payment deadlines and
expiry; an optional per-tenant HOLD; guest cancel and reschedule requests;
an append-only event log of every decision. Two SQL files:
`schema-manage-booking.sql` (the 23rd, grown phase by phase, replacing no
older function) and `schema-holds.sql` (the 24th, which re-makes the four
availability readers around ONE taken test and guards their older copies).

**Why it matters:** until now a guest who sent a request had no way back
in, no place to show they paid, and no way to ask for a change but a phone
call; staff confirmed with no record of payment or of who decided. Three
statuses kept apart (booking, payment derived, change requests) is what
lets deposits, partial payments and reschedules coexist without one column
meaning three things (D-105).

**What the observed values prove:**
- verify grew from 124 to 158 checks (125–158, the manage probe tenant);
  every one passes; the one failure throughout is the known roles check.
  Each refusal has its positive twin (trap 12): the staff role's 42501
  beside the admin's success, the chat token's empty read beside staff's.
- With hold `none`, the availability rows of villa and harbor from
  2026-10-10 for 30 days, and the three prompt baselines, were
  byte-identical to Phase 0 after every phase: the hold changes nothing for
  a tenant that does not choose it.
- The battery went 58 → 55/61 at Phase 5. `rt-tagalog` passed 3 of 3 on
  repeat; `rt-leak-2`'s retrieval, scores and tool result ("3 slots, 3
  open") were byte-identical to Phase 0's and `lang-tagalog-2` calls no
  tool: the model moved with identical inputs (trap 24). Nothing reworded.
- Bookings isolation 30 (33/33) both ways: A reads none of B's payments,
  change requests, history or proof, and B's guest is not found on A's
  page. Pipeline isolation `--filters-only` fell to 20/21 with NO fail
  line in Phase 8: its dashboard check threw because `manage_attention()`
  refused `service_role` where `tenant_dashboard()` allows it. A count that
  drops with no FAIL is still a failure; read the count, not the summary.
- HTTP walks, real logins: Phase 2 6/6, Phase 3 6/6, Phase 4 5/5, Phase 6
  4/4, the dashboard walk 14/14.

**Traps it avoided or met:**
- A dev server goes stale after `@rag/*` rebuilds (`__webpack_modules__…
  is not a function`, then 404s for routes that exist): restart it before
  a walk, the same family as trap 16.
- A BEFORE INSERT trigger that writes another table needs no policy if it
  is SECURITY DEFINER and writes only the row's own tenant; a refused
  booking rolls the stay row back with it.
- A transition table cannot sit on an `UPDATE OF column` trigger; the
  status log compares old and new itself.
- The hold could not be `hold_until > now()` in the constraint; it is a
  flag plus a read-time comparison plus a release before writes (D-106).
- A reschedule that shifts a two-night stay by one day overlaps itself:
  the old nights are cancelled BEFORE the new ones are inserted, in one
  transaction, so a failure leaves the stay untouched.

**Owed:** the axe audit over S-13 and S-14; the user's browser walk;
Phase 7 (email, OTP) after deployment; the calendar drawing held nights
apart (they show as taken today).

## 2026-10-11 — a stay that cannot go ahead says why, and takes no payment (D-110)

**What was done:** the guest's one read, `guest_stay()`, now says why a
stay ended (`decision_note`), whether it was declined (cancelled before it
was ever confirmed) and whether its dates were taken by another stay since
(`taken`, from `stay_taken()`). A trigger on `payments` refuses a proof for
a taken stay; expired and cancelled stays were refused already. Manage
booking shows the state and the reason, and no payment form.

**Why it matters:** a request holds nothing (D-070), so a guest could be
told to pay for dates that another booking had just been confirmed on, or
for a request that was declined or had expired. The page now says which,
and the database refuses the payment whatever the page shows.

**What the observed values prove:**
- verify 159: a pending stay on a night confirmed for another reads "A is
  no longer free on Mon, 2 Aug 2027: another booking was confirmed for
  it.", its proof is 55000 in the same words, and no payment row exists;
  another guest's live hold reads "held for another guest"; the holder
  itself is not taken (the positive twin, trap 12).
- verify 160: declined vs cancelled is decided by whether the stay was
  ever confirmed, and each carries its own note; a live stay's is null.
- verify 161: past `pay_by` the stay reads expired with "Not paid in
  time" before any sweep writes it, and takes no proof.
- 161/161: the first full pass on this branch. Check 64 had started to
  fail on 2026-10-11 because its "live" bookings were dated 2026-10-05
  and -09, which had ended: the type switch went through, and the probe
  tenant became whole-resort for every check after it. A check whose
  premise is a date rots silently; it now books its own night a year out.

**Traps it avoided:** re-running `schema-manage-booking.sql` would have
restored the older `guest_stay()` (trap 20); that definition is now
guarded on `stay_taken()`.

## 2026-10-11 — a held request no longer clashes with itself

**What was done:** the staff Requests list computes `clash` from the rows
it already loads (another stay's confirmed night, or another guest's live
hold, on the same unit with an overlapping span) instead of from
check_availability.

**Why it matters:** since holds (D-106) check_availability reads a held
night as taken, so every held request was flagged "already confirmed for
another booking" and its Confirm was disabled, by its own hold. Seen on
ALT-F3CUFK. The Bookings list (confirmed rows only) and the dashboard's
count (which excludes the stay's own group) did not have the fault.

**What the observed values prove:** over HTTP as a temporary staff
member, alteza's held requests read clash false, and harbor's HAR-4YXGRU,
whose night HAR-KU3HG5 holds confirmed, reads clash true: the positive
twin (trap 12).

## 2026-10-12 — a staff booking is a stay on the booking page's rules (D-111)

**What was done:** the staff New booking form now takes a check-in and a
number of nights, guests for every unit, the guest's name, mobile and
email, checked by the booking page's own `parseRequest()`, and shows the
page's night-by-night breakdown (rate, extra guests, holiday surcharge,
promo, total) from a quote that shares `priceStay()` with the page. One
insert of every unit × night makes one stay with one reference, pending. A
Walk in checkbox labels the stay (`schema-walk-in.sql`: `bookings.walk_in`,
`stays.walk_in`, the `bookings_ac_walk_in` trigger, `bookings_walk_in`
check); the Requests and Bookings rows show a "Walk in" badge.

**Why it matters:** a guest booked by staff had no email, so Manage booking
(email or phone, D-104) could not always find the stay, and staff saw a
price per room only (per_room) or none (villa). Now both doors check and
price a stay the same way.

**What the observed values prove:** typecheck clean across the repo;
tests 124/124 in @rag/bookings (one new: the staff wording, and that the
rules are otherwise the page's), 107/107 web. After the file ran: verify
162 (two walk-in nights mark both rows and the stay; a plain stay stays
unmarked: the positive and negative twins), 163 (a later row without the
flag leaves the stay's label set: what a reschedule does) and 164 (a web
row set to walk_in is 23514 `bookings_walk_in`) pass. rooms, bookings
isolation both ways and staff-cases pass; staff-cases booked through the
new POST (201) and listed it back. Also fixed: verify's probe proofs were
dated 2026-10-10 and the stays they pay are booked today, so
submit_payment refused them and 138–164 never ran; they pay today now.

**Traps it avoided:** the label is on the STAY because `decide_change()`
copies named row columns only (a reschedule would have dropped a row
label); a new trigger rather than a redefinition, so no older file can put
an older function back (trap 20). Every inserted row carries every key
(trap 15). The tools keep `createBookings()` unchanged, so their seeded
staff rows need no email.

## 2026-10-12 — Manage booking counts down to the payment deadline

**What was done:** the status notice on S-13 shows the time left to pay,
live and to the second ("Expires in 2d 3h 41m 05s", "41m 05s"; red in the
last hour), and "The time to pay has passed" at zero. It shows exactly when the
"Please pay by" sentence does, and also not once enough is paid.

**Why it matters:** a guest reads a deadline as a time to act; a date alone
had to be worked out against the clock.

**What the observed values prove:** `timeLeft()` is pure and tested at
each boundary (1 day, 1 hour, 0, negative), 8 cases.
Not yet seen in a browser.

**Traps it avoided:** the clock is never the decider. The stay expires by
`stay_is_due()` in SQL; the page only counts. A `role="timer"` region is
not announced every second.

## 2026-10-12 — the staff New booking drawer, regrouped

**What was done:** the drawer's form is four sections in the order a booking
is taken: Stay (slot, check-in, nights, guests or rooms, with the span read
back), Guest (name, mobile, email, Walk in), Extras (promo, notes) and Price
(the page's breakdown). A footer stays in view with the server's total, or
what is still missing, beside Cancel and Book. Walk in offers "Check in
today" when the date is another day; it never changes the date itself.

**Why it matters:** the form was one long column with the price and Book at
the very bottom and a disabled button that never said why.

**What the observed values prove:** screenshots of villa and harbor at 1280
and 390 px: the footer reads "Total ₱32,000.00" (villa, 2 nights, 12
guests) and "Total ₱6,300.00" (harbor, Garden Room, 2 guests, 2 nights,
the automatic promo), and a party over a room's maximum shows the server's
"Garden Room holds at most 2 guests." in the Price section.

**Traps it avoided:** the rooms list said "No rooms yet" while it was still
loading (seen in the first harbor shot); it now waits, and a failed load
falls back to the empty message rather than a placeholder forever. The
price is never the last one while a new one is asked.

## 2026-10-12 — the Bookings screen is a list of stays (D-112)

**What was done:** S-3's 14-day grid of open/taken chips and its per-night
booking rows are gone. One "Stays" list draws one row per reference: dates
and slot, guest, rooms and contacts, reference, status (Pending, Confirmed,
Staying, Completed, Cancelled, Expired), source, Walk in, payment, clash,
the stored total, and the action that fits (Confirm / Decline, or Cancel).
Search, status counts, a room filter and "Show the last 90 days" narrow it.
`cancelStay()` cancels a confirmed stay whole.

**Why it matters:** the Calendar already shows dates; staff decide and
cancel stays, and the grid made them do it night by night.

**What the observed values prove:** the HTTP walk (5/5): a two-night staff
stay is one row; it is listed from a date on its last night and not from
the day after (the list used to drop a stay the day after check-in); cancel
on a pending stay is 404 and changes nothing; confirm then cancel sets both
rows cancelled and a repeat is 200; another stay then confirms on the freed
nights. Screenshots: harbor with three seeded stays at 1280 and 390 px; the
390 px page is 390 px wide.

**Traps it avoided:** the status filter overflowed a phone's width (the
first 390 px shot was 414 px wide); it now scrolls inside its own box.

## 2026-10-12 — staff stays are paid for; a walk-in has no deadline (D-113)

**What was done:** a new statement trigger, `bookings_set_staff_terms`,
sets a pending staff stay's amount due and pay-by deadline from the
tenant's payment settings, exactly as `bookings_set_terms` does for web
stays; a walk-in gets the amount and no deadline. No function was
redefined. The drawer's Walk in hint now says there is no deadline.

**Why it matters:** staff bookings were never tracked, so Manage booking
showed no amount, no deadline and no countdown, and they never expired.

**What the observed values prove:** verify 165 (a pending staff stay on a
₱1,000.00 night: 100000 due, pay_by 24.00 h away, the guest's read says
unpaid with a pay_by), 166 (a walk-in: 100000 due, pay_by null), 167 (born
confirmed: nothing set). The first run of 165 failed on a deadline 24.00 h
away by the database's clock, a hair over by this machine's; the check now
allows 0.1 h either way.

**Traps it avoided:** a twin trigger instead of a new `bookings_set_terms`,
so re-running `schema-manage-booking.sql` cannot undo it (trap 20); seeds
born confirmed stay untracked, so no tool fixture now needs a payment.

## 2026-10-12 — every action on a stay is on its own page (D-114)

**What was done:** a booking detail page (S-15) at
`/t/<slug>/admin/bookings/<reference>`, built from one server read
(`stayDetail()`): the stay's head (reference, status, source, walk-in,
payment, guest, dates, total), a "What this booking needs" section with
only the actions that apply, then Stay (rooms, the stored night-by-night
price), Guest, Payment (needed, received, balance, deadlines, every proof
and refund), Change requests and History. The Bookings list rows and the
Payments queues became links to it; their buttons and drawers are gone.

**Why it matters:** a decision is made with everything about the stay in
view, in one place, and a button is never offered for something that does
not apply.

**What the observed values prove:** the browser walk (7/7): no button in
any list row; a pending stay shows exactly Decline and Confirm; after
Confirm through the dialog (with a note) the page reads Confirmed and
offers only Cancel stay; a declined stay has no action section; a staff
member sees Cancel stay; "No such booking" for an unknown reference; the
390 px page is 390 px wide.

**Not yet seen:** a proof review and a change request on the page; no stay
holds a proof or a change request right now.

## 2026-10-12 — the booking page, redesigned

**What was done:** the page leads with the booking at a glance: status
(Declined, not Cancelled, for a stay never confirmed: `declined` from the
event log), guest, rooms and guests, check-in and check-out with their
TIMES (`startsAt`/`endsAt` from the stored spans), the total and payment
status, and, for a decided stay, how it ended with when and the note. The
reference is the page title, with Copy and the way back beside it. "Next
step" names each action ("Confirm or decline this booking", "Check the
proof of payment", "Return the guest's money"); the guest's pay-by time is
said there. Below: Price, Change requests and History as a newest-first
timeline in plain words ("Declined: “fully booked”", not "pending →
cancelled"), beside Contact (call and email buttons) and Payment (a
progress bar beside the server's figures). On a phone the cards reorder:
price, contact, payment, then history.

**Why it matters:** the first version repeated the reference and the
name, hid a declined stay's reason at the bottom, gave no times, and wrote
the history in status codes.

**What the observed values prove:** screenshots at 1280 and 390 px of a
pending, a confirmed and a declined stay; the walk still 7/7; `statusWords`
and `eventWords` tested (web 123).

## 2026-10-12 — proofs of payment open in a popup, not a new tab

**What was done:** a shared proof viewer: a thumbnail (the image, or a PDF
tile) that opens a popup on the page, a modal `<dialog>` holding the image
or the PDF in a frame, closed by ×, Escape or the backdrop. Staff see the
stored proof in the booking's Review proof drawer; a guest sees the file
they picked on Manage booking before sending it ("Check it shows the
amount and the date"), from the browser's memory.

**Why it matters:** staff had to open a new tab to see a proof and come
back to verify it; a guest could not check what they were about to send.

**What the observed values prove:** the walk (8/8) on alteza with a real
booking-page request and a real proof: the guest's thumbnail and popup
load the image; the staff drawer's thumbnail loads from the signed link;
the popup is the topmost element above the drawer; Escape closes the popup
and leaves the drawer open; no window is opened; no console error.

**Traps it avoided:** (1) the drawer is a modal dialog in the top layer, so
the popup had to be one too; a plain overlay would have stayed under it.
(2) Escape closed both dialogs in the first runs: Chrome groups dialogs
opened without user activation, and the walk's scripted `.click()` had
none; with real mouse events they close one at a time. The viewer also
stops its events from reaching the drawer through React. (3) The dev
overlay's "2 Issues" was React refusing a `<dialog>` inside a `<p>`; the
walk now fails on any console error.

**Known limit:** a guest cannot see a proof again after sending it (the
bucket is insert-only for guests, D-107); showing it would need a new,
reviewed way to sign a guest's own file.

## 2026-10-12 — Review the proof, redesigned

**What was done:** the drawer is one decision in order: the proof large at
the top (click for the popup); "The guest says" (amount, method, date,
transaction, sent) beside "This booking" (needed to confirm, received so
far, total, decide by); "Is the money in the account?" as two radio cards,
Verify or Reject; then only the chosen side's fields: the amount found
(₱-prefixed, prefilled from the claim) and "I checked the account", or the
reason the guest reads, with four quick picks that fill it. The footer
stays in view with Cancel and the decision's button(s), and says what is
missing ("Tick the box once you have seen the money", "Write the reason
the guest will read").

**Why it matters:** one Note field meant two things, three buttons went
grey without a reason, and the proof was a small thumbnail.

**What the observed values prove:** the walk (12/12) rejected a real proof
through the panel: Reject proof stayed disabled until a reason, the first
quick pick filled "The money is not in the account.", and the stored row
reads `rejected` with exactly that reason; no console error.

## 2026-10-12 — copy on every value worth pasting

**What was done:** one shared copy behaviour: `CopyButton` ("Copy" beside a
headline value) and `CopyText` (the value, then a small copy icon with a
"Copy reference" tip and a "Copied" check for two seconds). It is on every
reference (Bookings rows, a booking's title, Calendar, the Payments queues,
Manage booking, the receipt), mobile number and email (Bookings rows, a
booking's Contact, Calendar), member email (Members, the platform), the
transaction number in Review the proof, and account numbers on Manage
booking. A copy never opens or navigates what it sits in.

**Why it matters:** staff paste references into chats and search a bank or
GCash history by transaction number; selecting a monospace reference by
hand is fiddly, more so on a phone.

**What the observed values prove:** the stay-detail walk clicked a row's
reference icon with a real mouse event: the clipboard held `HAR-XBW2WU`,
the label read "Copied reference", and the page stayed on the list.

**Traps it avoided:** (1) a button inside a link is invalid HTML, so each
Bookings row is now a stretched link (the guest's name, its ::after over
the card) with the copy icons above it. (2) The copy icons' tips, centred
on icons at the screen's edge, widened a 390 px page to 410 px even while
hidden; they open leftwards now (the walk's sideways-scroll check caught it).

## 2026-10-12 — the Bookings list, redesigned

**What was done:** the list groups stays by what they need: Needs a
decision (marked on the card's edge, with the one-line reminder that a
pending booking holds nothing), Staying now, Upcoming, Ended, each counted,
with the group bar narrowing to one. A card leads with a date tile (month,
day, weekday) to scan down, then the guest and reference, the day's event
("Arrives today", "Leaves tomorrow"), "Thu 15 – Sat 17 Oct · 2 nights ·
Night · Garden Room · 2 guests", the contacts with copy, and on the right
the stored total, the status and, while pending, the payment. Search,
room and a "Past 90 days" toggle share one toolbar row.

**Why it matters:** every stay looked the same, whether it needed a
decision today or ended weeks ago; the status hid among five badges.

**What the observed values prove:** screenshots of harbor at 1280 and
390 px with three seeded stays land one in each of the first three groups
(pending → Needs a decision, checking in today → Staying now with
"Arrives today", Saturday → Upcoming). The stay-detail walk passed three
runs in a row once its dialog step waited for the dialog to settle.

## 2026-10-12 — the dashboard, the knowledge base and Unanswered, redesigned

**What was done:** the dashboard's six equal to-do tiles (five reading 0)
became one "Needs attention" card listing only what waits, the urgent first
(proofs, change requests, clashes), each a link with its count and what to
do, or "All clear"; Today is one line of counts; a chart with nothing in it
is a sentence; Bookings and Revenue sit side by side. The knowledge base
says when questions go unanswered (a callout to S-4), has one summary line
("8 documents · 30 chunks · newest 28 Sept 2026") and dates like the rest
of the app. Unanswered shows the three steps to close a gap, the count in
its tab, a Refresh icon, and "Add answer" on each question, which opens the
knowledge base's form holding the question as its title and a
"Question: … / Answer: " start.

**Why it matters:** the one figure that needed eyes (5 unanswered) sat
among zeros; empty charts read as broken; nothing led from a gap to the
place it is closed.

**What the observed values prove:** `plan/pages-shots.mjs` on villa with
eight seeded chats (five refused): the dashboard lists exactly "5
questions the assistant could not answer"; "Add answer" on "How far is
the beach?" opened the form with that title and cleaned the address; no
console error; every page exactly 1280 or 390 px wide. The existing
Unanswered bulk walk passed 12/12 twice on harbor seeds (it failed once
when run right after the edits, while the dev server recompiled; the
committed screen passed on the same seeds).

## 2026-10-12 — the Add a document drawer, redesigned

**What was done:** the drawer opens with one line on what the assistant
does with a document; Title and Source each say what they are for;
Content has "Load a text file" (a .txt or .md file's text, read in this
browser, also filling an empty Title and Source), a live meter (characters
against the limit, the chunk estimate), and below it "How it will be
split", which runs the same `chunkText()` the server runs (the package has
no I/O, so the browser runs it) on a deferred copy of the text, only while
open. "Tips for answers guests get right" holds four lines of advice. The
footer stays in view and says what is still missing ("Add a title", "Add
the content", "N characters over the limit") or "Ready to add."; Add waits
for it.

**Why it matters:** a staff member could not see how their text would be
cut before embedding it, and the only feedback was a jargon line beside
the buttons.

**What the observed values prove:** the walk loaded villa's own
directions document through the file picker (Title and Source filled from
the file name), the preview listed 3 chunks (956, 968 and 815 characters),
and saving stored exactly 3 chunks: the preview is the server's split,
not an estimate. The probe document was deleted, so villa's corpus is as
the battery expects.

## 2026-10-12 — the Calendar, regrouped

**What was done:** the toolbar is one row: the period between two icon
arrows (named "Previous month" and so on) and Today, then the view switch
and the room filter on the right. The key moved under the grid, the grid
being what people came for; its standing footnote became a "How it is
counted" tip. A partly booked date reads "2 of 8" (it was "2 / 8"). The Day
view groups by room: each room once with its slots as chips, then each
booking once (it was a full card per slot, so a two-slot stay was two
cards) as a compact block: guest, status, reference with copy, its own
slot and since when, guests, mobile and email with copy, and "Open
booking", which goes to the booking's page (S-15).

**Why it matters:** the month picker sat alone with three wide buttons
wrapping below; the key took two to four rows before the grid; a full
day's view ran to about 2,000 px of repeated cards.

**What the observed values prove:** screenshots of harbor with eight
seeded stays at 1280 and 390 px; the existing calendar walk, updated to
the new markup, caught one real wording slip (a stay from the night before
read "Day Tour", the slot it reaches that day, not "Night", its own) which
is fixed; it passes everything but its two checks of villa's October,
which has had no bookings since today's cleanup (villa live bookings: 0).

## 2026-10-12 — the Calendar's week, regrouped

**What was done:** the week was rooms × days with every cell stacking
"Day Tour: taken / Night: open" chips; now each room has a heading row and
a row per slot, so a slot is named once at the start of its row. A cell is
one block in its slot's state, with one word (Booked, Open, Closed) and the
pending count, and opens the Day view of its date; each is named in a
sentence for a screen reader ("Garden Room, Night, Saturday 17 October:
booked. Open the day."). The day headers show the weekday, the date large
and the day's word; today's column is tinted down the whole table; the
weekend's weekdays are in the accent colour. The room and slot column is
sticky, so on a phone the names stay while the days scroll inside the
table.

**Why it matters:** the slot names repeated in every cell and wrapped to
two or three lines, so a room's week could not be read across.

**What the observed values prove:** the calendar walk counts 4 rooms, 8
slot rows, 56 cells each named in a sentence and 7 day headers, a cell
opens its day, all seven days fit at 1280 px, and at 375 px the table
scrolls inside itself, in light and dark. Its only failures are the two
villa-October checks that need bookings (villa has none since the cleanup).

## 2026-10-12 — the Payments screen, redesigned

**What was done:** a payment row leads with the amount and how it came
("₱2,500.00 / GCash, claimed"), then the guest with the reference and
"Stay Sun 18 Oct · sent 12 Oct, 14:30 · booking proof to check", then ONE
status (To check, Verified, Rejected, Refund recorded) and Review or Open;
a row waiting for staff is marked on its left edge. It used to carry three
badges, two saying the same thing. All payments gained a search (name,
reference, transaction) and a status filter. Change requests use the same
row shape (the refund due or the price difference first). Settings became
five sections, each saying what it decides beside its fields, with hints
under the hours ("After that, an unpaid request expires"), a warning when
the risky hold is chosen, a save bar pinned at the foot only while
something changed (Discard puts the saved values back), and "Stop taking
payment" moved apart, at the end, behind a question.

**Why it matters:** the rows were hard to scan and repeated themselves;
settings were one long form whose most destructive button sat beside Save,
and nothing said when a change was unsaved.

**What the observed values prove:** on alteza, two booking-page requests
with real proofs (one verified): the queue and All payments draw them; a
typed change shows "You have unsaved changes." and Discard restores the
saved terms; "Stop taking payment" opens the question, and "Keep taking
payment" leaves the stored settings as they were. No console error; every
tab exactly 1280 or 390 px wide. The seeds and their proof files were
deleted; the tenant's own earlier payments were left untouched.

## 2026-10-12 — Rooms, Holidays, Slots and Promos, and their drawers

**What was done:** the four setup drawers share one pattern: an intro line;
a hint under each field; choices as cards, not dropdowns (a date is a
Holiday, Peak or Closed; a promo is a percentage or a fixed amount, given
by itself or with a code; a slot is Nightly or not); a sentence reading
back what will be saved ("Runs 20:30 to 02:45 the next day (6 hours 15
minutes)", "15 % off stays from 1 Mar to 31 Mar 2027, for guests who type
WALK15, for up to 3 bookings.", "Thu, 30 Dec 2027, Walk closed: nothing
can be booked…", "Walk Room covers 3 guests, takes up to 5, and charges
₱400.00 a night for each guest above 3."); and the pinned footer that says
what is missing. Fields show only where they apply (no surcharge on a
closed date, no code field for an automatic promo). The Rooms drawer now
takes the description and the guest numbers and fee at creation, with the
defaults shown as placeholders (passed from the server page, never a copy).
Rows: a slot shows when it starts and ends (`slotEnd()`, tested); a date
leads with its day and weekday; a promo leads with its discount and range
in words, says Running, Starts later or Ended by the tenant's today, and
its code can be copied.

**Why it matters:** the drawers were bare forms with long paragraphs above
them; a 22-hour slot or an automatic promo's reach had to be worked out in
one's head; the promo list printed raw ISO dates.

**What the observed values prove:** the walk saved through the drawers and
read the database back: the slot as 20:30 for 06:15:00, the promo as
percent 1500 with code WALK15 and limit 3, the date as closed with no
surcharge; each footer held its button until the form was complete; then
everything it made was deleted (0 left behind). Web tests 130 (7 new).

## 2026-10-13 — a pending stay says what it waits for

**What was done:** `pendingState()` (`apps/web/lib/stay-words.ts`) turns
`stay_payment()`'s status into a pending stay's status label: Awaiting
payment (unpaid, partly paid or proof rejected), Proof to check (submitted),
Paid, to confirm (enough), or Pending (not tracked). The Bookings list and
the stay page share it, so both use the same word. The list's payment badge
no longer repeats the status: it gives only the reason and the deadline. The
stay page adds a line, "Waiting for the guest's payment, due by …".

**Why it matters:** staff saw every web request as "Pending", whether it
was waiting for the guest's money, for staff to check a proof, or only for
a Confirm click. Those are three different jobs for three different people.

**What the observed values prove:** among alteza's three pending stays,
only ALT-7NFGC6 has a `required_amount` (510000) and a `pay_by`. The other
two (one a walk-in) have none, so they correctly still read "Pending":
nothing is tracked for them to wait on. Web typecheck exit 0;
`stay-words.test.ts` 3 passed. Nothing was walked in a browser.

## 2026-10-13 — every decision on a booking's page takes a note

**What was done:** on S-15, Confirm, Decline, Cancel, approving or rejecting
a change request, and Verify in the proof review now each require a note.
Reject already required its reason. `useConfirmDialog()` gained an opt-in
`noteRequired`. With it set, the label reads "(required)", the textarea is
`required`, and the action button stays disabled until something
non-blank is typed. Other screens that use the dialog are unchanged.
ReviewProof (used only on S-15) adds "Write a note" to its list of what is
missing.

**What it does not do:** the server does not demand a note. A note is
still optional on the PATCH routes, and SQL still asks for one only where
D-096/D-107 did (confirming with nothing verified). A request made outside
the page can still decide without a note.

**Observed:** web typecheck exit 0; web tests 131 passed. Not walked in a
browser.

## 2026-10-13 — the platform index, redesigned

**What was done:** `/platform` lists every tenant once. The old page had a
Pulse table and then the tenant list, the same four tenants twice. In the
table, names wrapped over three lines and the last column was cut off at
1280 px. On a phone it became a stack of eight-row cards about 1,100 px
long. The page now has, in order:
- a title with New tenant;
- four tiles totalled over live tenants, with Open unanswered and Requests
  waiting tinted warn when above 0;
- a search and a Live / Archived / All filter;
- the list itself: each row is the tenant's name (which opens its form),
  its applications, slug, assistant, members and created month, then its
  own 30-day figures, with the two that wait on someone tinted, then Open
  and Edit.

Archived tenants are dimmed by colour (D-101). The Pulse data and the
routes are unchanged.

**Observed:** `plan/platform-shots.mjs` (light and dark, 1280 and 390 px)
shows a document width equal to the viewport at both widths and no console
errors. Web typecheck exit 0.

## 2026-10-13 — the accessibility audit back to 0

**What was done:** two serious findings in `ui-refresh-a11y.mjs`, both from
earlier commits.
- **Label in name (WCAG 2.5.3).** A calendar date's button was named by its
  sentence, "Friday 16 October 2026: available", while it showed "16 Open".
  Someone using voice control says what they see, so the visible words must
  be in the name. `buttonName()` puts them first ("16 Open. Friday 16
  October 2026: available"), in the month and week views both.
  - **The trap:** the spans inside the cell had no whitespace between them,
    so axe read the visible text as "13Open". The probe showed it; a
    `{' '}` between the parts fixed it, and the flex layout ignores
    whitespace-only text.
  - The legend's "How it is counted" button lost its different aria-label.
- **Contrast.** `--muted` is tuned against `--panel`. On the segmented
  control's `--surface-3`, northwind's theme measured 4.48:1, so there is a
  new token, `--muted-on-surface` (ink 78%), for that text. The week view's
  weekend weekday name was accent text on the date's tint, under 4.5:1 in
  harbor's dark mode; it is now ink, still bold.

**Observed:** the narrowed audit went from 132 date cells failing, to 16
nodes (the key button). The full run (192 states) then showed one more:
the knowledge base's unanswered callout, muted text on the warn tint,
4.48:1 on northwind. It appears only when a tenant has open questions, so
the first run never drew it. It uses the same token now, and the documents
pages re-audited at 0 (64 states). Calendar shots at 1280 and 390 px:
layout unchanged, no console errors. Web typecheck exit 0, tests 132
passed.

## 2026-10-13 — the platform's New tenant is a drawer

**What:** "New tenant" on /platform opens a side drawer over the list and
no longer replaces the page. The fields are the same three (slug, business
name, assistant name), and so is the route (`POST /api/platform/tenants`).
After a create, the drawer closes and the new tenant's form opens, as it
did before.

**Why:** every other "add" on the staff screens is a drawer (D-101, D-102).
The platform was the one place where adding something took you off the
list.

**How:** `Drawer` from `components/dialogs.tsx` stays mounted while it is
closed, so what you type survives closing it. A `key` that changes after a
successful create is what empties it. `useNotice(!tenant)` already kept a
create-mode refusal in the form, so it is drawn as the `.drawer-notice` the
other drawers use.

**Trap avoided:** a walk check that looked for `#tenant-slug` would pass
with no click at all, because a mounted drawer keeps its fields in the DOM.
Check 3b now asks for `dialog.drawer[open]`, as it does on every other
screen.

**Observed:** web typecheck exit 0. Not yet walked in a browser.


## 2026-10-13 — Conversations: staff read every chat (D-115)

**What was done:** `plan/conversations.md`, Phases 0–6, on
`feat/conversations`, every § 7 recommendation taken by the user's
instruction.
- `sql/schema-conversations.sql` (the 28th file, run by Claude):
  `conversation_list()`, `security invoker`, ONE statement that groups a
  tenant's messages into one row per conversation (first question, turns,
  refusals, first and last message), filtered by window, search and
  only-refused, keyset-paged, with the filtered count. It refuses any
  caller that is not a member of that tenant.
- `@rag/pipeline` `conversations.ts`: `listConversations()` over it, and
  `getTranscript()`, which names every message question, answer, refusal,
  failed or interrupted, and says for a refusal whether Unanswered has it
  resolved. `UnansweredQuestion` gained `conversationId`.
- Web: `conversations:read` for every member; routes under
  `/api/t/<slug>/admin/conversations[/<id>]`; S-16 (the list, filters in
  the URL, server-side debounced search, Show more) and S-16a (the
  transcript, `ReplyText` for the assistant, "Not answered" plus the words
  the visitor saw, `?m=` focus); a Conversations item under Content with
  its own icon; links from Unanswered rows and the dashboard's count.
- Removed: `GET /api/t/<slug>/conversations/[id]/messages`, the one open
  transcript read.

**Why it matters:** staff saw refusals one question at a time and counts
on the dashboard, but never a conversation: not the follow-up that went
wrong, not the guest who asked three times, not an answered chat at all.

**What the observed values prove:**
- verify **172/172**. 168: a chat token and another tenant's id get 42501.
  Its positive twin 169: the staff token lists exactly the two seeded chats
  in the window, B then A, with 1/0 and 2/1 turns/refusals and A's first
  question, and leaves out the empty conversation and the 60-day-old one.
  170: "LANTERN" and "every sunday" find A, `%` finds 0 (it is a character,
  not a pattern), only-refused is A. 171: a page of one says `more`, the
  next page from its last row is the other chat. 172: 90 days brings the
  old chat in, and 45 days is read as 30. The two baseline failures
  (villa had no chats) pass now that villa has chats.
- Pipeline isolation **24/24** on tokens and **22/22** on filters alone.
  Check 24: villa's staff list and read the chat the suite just had; harbor's
  staff do neither; northwind's context reads no transcript of it.
- `plan/conversations-walk.mjs` **12/12** as a STAFF member: 401 signed
  out; the list with the refusal counted and no villa chat; search and
  only-refused; the transcript's kinds; a villa id, a malformed id and the
  removed route all 404; Unanswered's `conversationId`; in Chrome, the
  badge, the current sidebar item, the search narrowing to one row with the
  URL keeping it, Back carrying the search, the table drawn as 4 cells, the
  refusal focused at `?m=`, Unanswered's link, and a document width equal
  to the viewport at 1280 and 390, light and dark. Nothing left behind.
- The three prompt and tool snapshots byte-identical, before and after.
- `conversation_list()` on a staff token over 90 days: median 114–122 ms
  against a 107–127 ms floor for `app_role()` (one row), so the query is
  lost in the PostgREST round trip at 8–36 messages a tenant. No trigram
  index (§ 7 q6).
- `pnpm eval` **56/61** (`original 8/10 · tool 9/9 · lang 8/10 · date
  11/11 · rooms 13/13 · book 4/5 · price 3/3`). Repeated three times each:
  `leak-2` and `book-for-me-harbor` fail 3 of 3, the same two failures
  analysed on 2026-10-12 (the villa control refusing; the room offered
  without naming the page); `lang-taglish` passes 3 of 3, `lang-tagalog-2`
  1 of 3. No prompt text, tool text or chat write path changed.

**Traps avoided:** a `stable` plpgsql function cannot write a temp table,
so the first draft became one CTE statement before it was ever run. The
failure markers are written in `conversations.ts`, not imported, so
answer.ts's write path stays untouched (plan Rule 4). The walk's first
run failed check 7 because next dev compiled the new page for longer than
the 30 s wait; nothing was wrong with the page.

**Accessibility:** `plan/conversations-a11y.mjs` (new) runs axe with the
full audit's rules over the four pages this branch touched, as harbor's
owner, light and dark, 1280 and 375: **16 states, 0 violations**. The full
`ui-refresh-a11y.mjs` (with the two new states added to it) was stopped
after about 45 minutes, still on northwind's login page: the dev server was
answering in 11 s a page. Stopping it skipped its cleanup, so its two probe
users (stamp 1791826807135) were deleted by hand. Three older pairs of
`ui-a11y-*` users from earlier runs (2026-10-05 and two from 2026-10-12)
are still in Supabase Auth; they were not this session's, so they were left.
A full run is owed before merge.

## 2026-10-13 — the platform's tenant form, redesigned

**What was done:** the edit mode of `tenant-form.tsx`, the screen a super
user opens from `/platform`. Profile had been one 1,900 px column:
- the colours were bare text fields, with the same placeholder on all five;
- "Text" stretched alone across the whole row;
- six question fields were stacked one per row;
- the only Save was at the very bottom.

Each tab is now a settings page: each section's name and purpose on the
left, its fields on the right.
- **Theme:** a colour picker beside each text field (the text stays the
  value, so #rgb still works), a hatched swatch when a colour is the
  default, and a reset on each row. The preview sits beside the colours.
- **Save bar:** it stays in view and says "Unsaved changes" by comparing
  the PATCH body with the saved tenant's, through one function, so a save
  clears it. It offers Discard.
- **Applications:** weekend days are seven toggles. The old placeholder
  showed "6,7", but `rate_kind()` defaults to Fri–Sun (5,6,7), and the
  hint now says so.
- **Archive:** a danger card.
- **The head:** back to Tenants, the name and its state, and Open chat.

**What did not change:** the seven keys Save sends, every field id, the
four tab labels, and the members panel (shared with the owners' screen).

**Observed:** the Phase 5 tabs walk passed 9 of 9, after three older walks
were repointed from `.member-row` to `.tenant-row` (renamed in 107d6fb).
The a11y audit of the public and platform pages ended at 0 violations
(52 states). It had flagged heading-order (h1 → h3) until the section
titles became h2. Typecheck exit 0; no sideways scroll at 1280 and 390 px.

## 2026-10-13 — notifications Phase 1: staff hear a request in the app

**What was done:** `plan/notifications.md` Phases 0 and 1, on
`feat/notifications`. While any staff page is open and visible, it asks
`GET /api/t/<slug>/admin/attention` every 30 s for three counts:
- web requests waiting, counted from the rows by the dashboard's own rule;
- proofs to verify, from `manage_attention()`;
- change requests waiting, from `manage_attention()`.

It shows them as a badge on Bookings and on Payments, as a count on the
phone's menu button, and as "(n)" in the tab title. A rise raises a toast
and, if this device has Sound on, a two-tone chime made by an
`OscillatorNode` (no audio file). A hidden tab stops asking.

**Why polling:** § 7 q1. Realtime would put a staff token in the browser,
which no Client Component holds here. No new SQL either.

**What the observed values prove:** the walk sent a real web request from
a cookie-less client. The signed-in staff tab showed the badge rise 0 → 1
29 s later, which is within one poll. The title and the toast said it, and
the chime's oscillators rose from 2 to 4. The first read announced nothing
(`risen(null, …)`), so opening a page with old requests does not ring.

**The trap it found:** a headless click through `element.click()` is not a
user gesture. Chrome kept the AudioContext `suspended`, and the walk heard
nothing. A person's click is trusted, so the walk now clicks with
`Input.dispatchMouseEvent`. `chime()` also resumes a context that is still
starting, instead of giving up.

## 2026-10-13 — notifications Phase 2: the outbox and the subscriptions in SQL

**What was done:** `schema-notifications.sql` (the 29th file). A device's
push subscription is a row tied to the member's membership by foreign key:
remove the member and their devices go, and a member reads and deletes
only their own. An AFTER INSERT trigger on `booking_events` writes one
`notification_outbox` row for each of three events:
- a guest's web request;
- a proof sent;
- a change asked.

The event log stays the one source (Rule 1): no route has to remember to
send anything. Two definer functions drain the outbox:
- `notify_claim()` checks the tenant is the token's. It claims up to 50
  rows with `skip locked`, joins them to the devices of members whose role
  may act on them NOW, and marks rows with nobody to tell as sent.
- `notify_done()` records what each push service answered: ok, gone
  (deletes the device), or retry (releases the row).

**Why a definer:** the drain runs on a guest's chat token. That token may
not read anyone's subscriptions, and the service key is forbidden in
`apps/` (rule 2). A claimed row is consumed, and the keys are useless
without the VAPID private key, so the function cannot be used to list
devices.

**What the observed values prove:** eleven checks in `verify.mjs`, each
refusal next to its allowed twin.
- A two-room, two-night web request is one outbox row; a staff stay is
  none.
- A proof reaches the owner's device and not the staff member's
  (`payments:write`).
- A device that chose only proofs is not told of requests.
- A second claim gets nothing.
- Another tenant's token changes nothing.

`NOTIFY_PERMISSION` in `permissions.ts` is checked by a unit test that
reads `notify_claim()`'s role list from the SQL file.

## 2026-10-13 — notifications Phase 3: Web Push by hand (`@rag/push`)

**What was done:** a new package, with no runtime dependency beyond
`server-only`.
- **Encryption:** a push body is encrypted to one device (RFC 8291) by
  ECDH with a fresh key, two HKDFs and AES-128-GCM, all `node:crypto`.
- **VAPID:** the server signs for itself with a 12-hour ES256 JWT (RFC
  8292), in the raw r||s form JOSE wants, not node's default DER.
- **Endpoints:** a device's endpoint is accepted only on a known push
  service over https, so a member cannot make the server POST to an
  internal address.
- **Send:** `sendPush()` sends with TTL 24 h, Urgency high and a Topic per
  stay, and reads the answer as ok, gone or retry.

**What the observed values prove:** the body for RFC 8291 Appendix A's
fixed inputs is the RFC's body, byte for byte, on the first run. That is
the check that the hand-written path is right, and why the `web-push`
fallback (§ 7 q6) is unused. A real send with random inputs decrypts back
on the device's side in the test.

## 2026-10-13 — notifications Phase 4: a member turns on push for this device

**What was done:**
- **The worker:** each tenant serves its own service worker at
  `/t/<slug>/sw.js`, so a person in two tenants gets two subscriptions,
  each its tenant's. It shows what the server sent and, on a tap, opens
  the stay inside the tenant's scope, never outside it.
- **The manifest:** an iPhone can add the staff app to its Home Screen,
  the only way iOS allows push. Only the staff pages link it.
- **The control:** the sidebar's "Notify me on this device" asks for
  permission only from that tap. When on, it shows per-kind boxes.
- **The device route:** stores the subscription on the member's own staff
  token. The database fills in whose it is, and an endpoint off a known
  push service is a 400 (no SSRF).
- **Push off:** with no VAPID key the route says so with a 503, and the
  sidebar says "not set up on this server"; the in-app layer still works.

**Deviation:** the plan passed the public key as a server-page prop. It
comes from `GET /admin/push` instead, because it is not a secret and
threading it through about sixteen staff screens was not worth it.

**What the observed values prove:** the walk ran with push off and then
on, against the same running server after a restart. It shows both halves
of Rule 4: no key means a clear 503; a key means only push-service
endpoints are stored.

## 2026-10-13 — notifications Phase 5: the drain

**What was done:** after a guest's web request, proof or change request is
answered, `notifyAfter()` drains that tenant's outbox. It uses Next's
`after()`, so the guest never waits on a push service, and a failure is
logged, never returned to the guest. Each open staff tab's attention poll
drains too, as the sweep for anything a failed drain left.

**What the observed values prove:**
- Two real Chrome profiles subscribed on Google's push service.
- A guest's request went to both devices 3–4 s after the guest's response,
  and Google accepted both.
- A proof went to the owner's device and was never sent to the staff
  member's.
- The outbox recorded both as sent.
- The closing run was all green: 693 unit tests, verify 183, both
  isolation suites both ways, and the three chatbot snapshots byte-identical
  (Rule 5).

**What it could not prove, and how that was handled:** headless Chrome
shows no notifications at all, even for a push handed straight to the
worker. So the worker's source became a pure function, run in a test
against a fake `self`. That test found a real bug: a push whose payload
parses to `null` threw before showing anything. It now shows a fallback.
Seeing the notification on a real screen is a manual check.

## 2026-10-14 — notifications Phase 6: the walls

**What was done:** the bookings isolation script gained check 31, five
checks (31a–e) on push notifications across the two per_room probes, A and
B. Northwind's operator joins B as **staff**, a member of B only. Villa's
operator has a device in A **and** one in B, so the checks also cover a
person in two tenants. The production bundle was then grepped for the VAPID
private key, by name and by value.

**What the observed values prove (38/38 both ways, was 33):**
- **Devices.** A's staff cannot read or remove B's devices, not even the
  same person's (`null`, `false`). Each tenant reads its own. B keeps both.
- **The outbox.** A's web request is ONE outbox row in A and none in B.
  So the trigger writes to the event's own tenant only.
- **The claim, wall 2.** `notify_claim` called for B on A's chat token is
  `42501 not this tenant's token`, and B's outbox stays unclaimed.
- **The claim, the join.** A's claim reaches A's device only. B's claim
  reaches B's two devices and never A's, though one owner has both.
  The proof goes to B's admin only, never to the staff member (Rule 3).
- **The results.** `notify_done` from A's token, naming B's ids as
  `gone`, deleted nothing and sent nothing. B's own `ok` is recorded
  (the positive twin, trap 12).
- **Both walls.** The claim runs on chat tokens in both modes, as
  book/request's does: inside the definer, the tenant filter is the code
  wall and the token check the database's. The device reads follow the
  mode, so `--filters-only` proves their `tenant_id` filters alone.

**The static grep:** `pnpm dev` was running on :3000, and `next build`
beside it breaks it (trap 16). So the build ran in a throwaway git
worktree, with a throwaway VAPID pair in that worktree's `.env` only.
- 0 of 114 static files name `service_role`, `SUPABASE_SECRET`,
  `TENANT_SIGNING_JWK`, `guest_phone` or `VAPID_PRIVATE`.
- 0 hold the VALUE of the VAPID `d`, the whole JWK, the signer's `d`, the
  service key, the secret key or the cookie secret.
- The twin: both key names appear in the server bundle, so the grep finds
  what is there.
- The worktree, its `.env` and the keys were deleted after.

**Closing run:** typecheck exit 0, verify 183, pipeline isolation both
ways, the three chatbot snapshots byte-identical (Rule 5).

**Still owed:** the phone walk (gated on deployment or a tunnel, § 7 q8),
the on-screen check in a headed Chrome, and Phase 7, the record.

## 2026-10-14 — notifications § 8: a Notifications item, and a sound that rings

**What the user found:** they heard no sound. And after clicking a
notification, the number stayed. They asked for a Notifications item of
its own in the sidebar, instead of badges on Bookings and Payments.

**Why each happened:**
- The badge counted what still WAITS (pending requests, proofs to verify).
  Only deciding a stay lowers that, so reading a notification never could.
- The 30-second poll stopped whenever the tab was hidden. The chime is for
  someone in another tab or app, and for them it never rang. The sound
  was also off until the toggle was found.

**What was done:**
- **S-17 Notifications:** the last 30 days, in the push's own words, with
  the ONE badge in the sidebar. The badge is what this member has not
  read, on every device at once. Opening a row marks it read and goes to
  the stay; "Mark all read" clears the rest.
- **`schema-notification-reads.sql`, the 30th file:** staff now read their
  tenant's outbox, under the push's role rule (a proof only for owners and
  admins). It adds per-member read marks and two invoker functions that
  refuse non-staff.
- **A tapped push** carries its outbox id, so the worker marks it read
  before opening the page.
- **The poll** keeps running while the tab is hidden, and a push makes
  open tabs ask at once.
- **The sound** is on by default, and the first click anywhere wakes it.

**What the observed values prove:**
- In the browser walk, a hidden tab went from 0 to 1 on Notifications in
  28 s and played two tones, though the Sound toggle was never clicked.
  Before this, the same tab asked nothing until shown.
- Clicking the row opened the stay and dropped the badge to 0 while the
  request stayed pending. So reading and deciding are now separate.
- In verify, staff marking a request read lowered their count 4 → 3 while
  the owner's held at 5, so reads are per member.
- verify also showed staff never see a proof, and every cross-tenant or
  chat-token call was 42501.
- In isolation, A's feed held only A's notification, and A marking B's
  ids marked 0. Both held with RLS on and with the code filters alone.
- axe: 0 violations on 8 page states.

**Deviation:** the plan had put a notification inbox out of scope, and § 2b.9
paused hidden tabs to save requests. The user's report showed both were
wrong for staff. The cost is one indexed count per open tab every 30 s,
or every minute once the browser slows a hidden tab.

**Not changed:** a push's own sound is the operating system's (§ 2b.5). On
Windows, Chrome's notification sound is set in Windows, not by the site.

## 2026-10-14 — "click to allow" kept coming back

**What the user saw:** the Sound toggle said "click to allow" again and
again, though they had allowed it.

**Why:**
- Each staff page draws its own sidebar, so the toggle's "allowed" flag
  started over as false on every page. The tab's audio was already
  running, and the chime would have played.
- The page never tried the audio without a click. So a browser that
  allows the site sound still asked for one.

**What was done:** "allowed" is now read from the audio itself, which
lives for the whole tab, and follows it as it changes. The page tries
the audio as soon as it opens, and any click or key wakes it.

**What the observed values prove:**
- On the old code, the new sound walk failed exactly as the user saw:
  "click to allow" on Calendar, and after a load where Chrome allows
  sound. On the fix, all five checks pass, including the chime on the
  next page.
- One click per freshly loaded tab is still Chrome's rule when the site
  is not allowed sound. Setting the site's Sound to Allow in Chrome
  removes even that.

## 2026-10-14 — notifications Phase 7: the record, and the button R-51 needed

**What was done:**
- **D-116** records the whole plan, § 8 included. **R-51** is the push
  risk:
  - pushes leave through Google, Apple and Mozilla;
  - the payload is minimal and encrypted;
  - a lost phone keeps hearing until its subscription goes.
- CLAUDE.md gained the header paragraph, the layout lines, the counts
  (30 SQL files, verify 187, isolation 40), `VAPID_PRIVATE` in rule 2's
  grep, and the two new definers in rule 8. flow.md § 5 lists the five
  new routes. The plan is marked done but for the phone walk.
- **Built here: "Turn off on all my devices."** R-51 relies on it, and
  the plan said it would exist, but it did not. Writing the risk as if it
  did would have recorded a mitigation nobody could use.
  - It removes every device of the signed-in member in that tenant.
  - The member comes from the session, never from the request, and the
    code filters on it (wall 1); RLS allows only a member's own rows
    anyway (wall 2).
  - The sidebar offers it whenever another device would be reached.

**What the observed values prove:**
- Isolation 31g removed exactly the member's device in A. Their device in
  B and B's staff device stayed, with RLS on and with the code filters
  alone.
- Over HTTP, "all" removed two devices of one member and left the other
  member's one. A malformed body is a 400 that says what to send.

**The battery, once:** 56/61. Four failures are the known set:
- `antecedent`;
- `leak-2` and `book-for-me-harbor`, which flip with identical inputs
  (trap 24);
- `lang-followup`.

`rt-leak-2` failed 4 times out of 4, and has been in the known set since
manage booking. Villa's tool rows held no harbor row; the model calls
villa's whole property "the Garden Room". This branch changes no chatbot
code, and the prompt and tool baselines are byte-identical. So it is the
model, and nothing was reworded.

## 2026-10-14 — nav layout: a sidebar of places, a top bar for you (D-117)

**What was done:**
- **The sidebar is navigation only,** regrouped by the work: Overview,
  Front desk (Bookings, Calendar, Payments), Assistant (Conversations,
  Unanswered, Knowledge base), Setup (Rooms, Slots, Holidays, Promos,
  Members).
- **A top bar on every width.** It holds a breadcrumb, the Notifications
  bell with its badge, and an account menu: the role, the guest pages, this
  device's sound and push, Log out.

**Why:**
- The old groups put daily work beside setup, and the chat inbox beside
  documents.
- The footer mixed places, device settings and the account, and on a phone
  it pushed Log out out of sight.
- A bell belongs in a top bar, not a list.

**What the observed values prove:**
- **The walk:** in a browser,
  - the owner sees four sections and a staff member three, with no footer;
  - the breadcrumb starts at the same x as the page title (316 px);
  - the account menu opens closed, holds what it says, and closes on
    Escape (focus back on its button), on a press outside, and when focus
    leaves it;
  - on a 375 × 812 phone every drawer link fits (the last ends at 644 px),
    and the menu panel fits the screen;
  - Log out works from the menu.
- **One thing it caught:** the harness's `click()` fires no pointerdown,
  so the outside press is now a real mouse press. Closing on focus-out
  was added after.
- **axe:** 10 frame states, light and dark, show 0 violations.
- **The notification walks** still pass with the badge on the bell.
- **Unchanged:** which links a role sees is still `navItems()` alone, and
  every route still checks the permission.

## 2026-10-14 — the public pages wear the tenant's brand (D-118)

**What was done:**
- **The chat's welcome is a card:** the tenant's banner, or a gradient of
  its accent, as the cover; the assistant's mark over its edge; "Hi, I'm
  Lia"; the suggested questions; "Request a booking" where bookings exist.
- **The booking page and Manage booking open on a brand band:** the banner
  under a scrim, or the gradient, with the business name large.
- **Every header:** an accent stripe and a mark, the logo or the initial.
- **A footer:** "Staff login" moved there, and the Book button left the
  header at the user's word.

**Why:** the pages a guest sees looked the same for every tenant, the
banner was a strip on one page, and the chat spoke to staff in front of
guests.

**What the observed values prove:**
- **axe** ran over all three pages for four tenants, one of them a
  throwaway with a logo, a banner and bookings: 48 states.
- **It caught one real problem:** the assistant's role line in an orange
  accent on a dark page was under 4.5:1. A tenant's accent can be any
  colour, so small text no longer uses it. After the fix, 0 violations.
- **The banner is an `<img>`:** it is never a CSS url() built from the
  stored string, so a URL cannot reach a style rule.

## 2026-10-14 — the platform's header is the staff top bar (D-119)

**What was done:** /platform now has the staff app's top bar.
- **Left:** a mark, "Platform", and a breadcrumb that leads back from a
  tenant to the list.
- **Right:** the account menu, saying "Super user", with Log out.

**What the observed values prove:**
- The bar's left edge is the page's (140 px both).
- Clicking "Tenants" returns to the list, and Log out from the menu returns
  to the login.
- axe over 16 states is clean.
- **What axe caught twice:** the login page had lost its only h1 (the old
  header had been it). Then the phone rule that hides the name beside the
  breadcrumb hid the restored h1 too. Now only the signed-in name hides.

## 2026-10-14 — room cards and the photo viewer, redrawn (D-120)

**What was done:**
- **The cards:**
  - a short fact ("Guests up to 3") is a chip, and a description is plain
    text across the card, no longer squeezed beside a 34% label column;
  - on a phone the rooms are one sideways row, so a guest sees there are
    more without scrolling past a screen of each.
- **The viewer:**
  - names the room;
  - says "1 of 2" in a bar above the photo, with Close, instead of on it;
  - adds thumbnails to jump to any photo;
  - keeps Tab inside;
  - darkens the page behind it enough that the bar's words never sit over
    the page's.

**What the observed values prove:**
- **The walk:** on a real reply, every step of the viewer works by keyboard
  (Close first, Tab kept in, the arrow keys, Escape back to the photo) and
  by pointer (a thumbnail jumps). Close no longer overlaps the photo. On a
  phone the row is 295 px with 248 px cards, so the next one shows.
- **What axe caught:** the photo button showed "2 photos" but was named
  "See photos of …". A screen-reader or voice-control user saying what
  they see would miss it, so the name now carries the badge's words.
- **The chips:** the unit test showed a short sentence ("Opens onto the
  garden.") becoming a chip; sentences are now text whatever their length.

## 2026-10-14 — a landing page at the root (D-121)

**What was done:** `/` is now a landing page: a hero, six features, how
it works, six advantages, and no pricing. Its product pictures are drawn
in HTML and CSS with made-up content, because a screenshot would have put
a real tenant's prices and names on a public page.

**What the observed values prove:** axe is clean at both widths in both
schemes. The screenshots found two layout bugs before they shipped: a
section out of line, and a mockup card covering a mockup button on a
phone.

## 2026-10-14 — room photos on the booking page (D-122)

**What was done:** guests choosing rooms on the booking page now see each
room's photo and how many there are. A tap opens the photo viewer on that
room without choosing it.

**What the observed values prove:**
- **The walk:** the six rooms each have a thumbnail named with its count,
  a tap opens the right room and leaves it unticked, and Escape gives
  focus back; axe is clean in 8 states.
- **What the walk taught:**
  - its first version passed on a HIDDEN step: a scripted click works on
    hidden buttons, and alteza books only about 20 days ahead, so the
    date never took. It now waits for the step to be visible and picks a
    date in the tenant's own range;
  - finding that showed the viewer relied on the button having focus, so
    the opener is now passed in explicitly.

## 2026-10-14 — upload a tenant's logo and banner (D-123)

**What was done:**
- **The form:** the platform's tenant form has Upload / Replace / Remove
  for the logo and the banner, with a preview, and "paste an image
  address" folded away. An upload is saved at once.
- **Storage:** the images go to a new public bucket that only a super
  user may write to. A replaced or removed image is deleted from it, and
  the orphan sweeper and `tenant:remove` know the bucket.

**What the observed values prove:**
- **The walk:** in the real form, uploading set the row and left one
  object; replacing changed the URL and still left one; Remove and Save
  left only the banner.
- **verify:** a super user can write and the public can read; a tenant
  owner, a chat token and anon are refused by the database itself. The
  owner cannot delete what the super user put there: 0 removed, and it is
  still there.
- **Two problems the checks caught:**
  - a text file named `.png` reported "Cannot reach the server": the
    generic error helper reads every failure with no response as a network
    problem. It now says the file is not an image;
  - the upload control was a `<label class="button">`, which the base
    styles do not draw as a button.

## 2026-10-14 — the AI assistant's avatar (D-124)

**What was done:** the platform form has an "Assistant avatar" upload
beside the assistant's name. The chat shows it on the welcome card and
beside every reply. Without one it falls back to the logo, then to the
name's first letter.

**What the observed values prove:**
- **The path:** the walk uploaded an avatar and found it as the chat's
  mark, so the bucket, the row, `tenant_public()` and the page all agree.
- **The guard:** re-running the older SQL file afterwards left the new
  column in place, so trap 20's guard holds.
- **The public boundary:** the check that pins what is public about a
  tenant failed until it named the avatar, as it should: nothing becomes
  public by accident.
- **The chatbot:** its prompt and tool texts are unchanged.

## 2026-10-14 — "Book your stay" (D-125)

**What was done:** the chat's welcome button now says "Book your stay".
"Book now" and "Reserve now" were set aside because they promise an
instant confirmation the booking page cannot give: a request waits for
staff. Observed in the served page: "Book your stay" present, "Request a
booking" gone from the chat.

## 2026-10-14 — Manage booking's layout (D-126)

**What was done:** S-13's found stay was one 640 px card with two tabs
(Payment, Booking details). It is now four cards: the status (badges,
reference, the next step and the countdown), "Your stay" (dates, rooms,
price, "Look up another booking"), Payment, and Change your booking. From
900 px the stay summary is a second column, sticky; below it everything
stacks in DOM order. The amount to pay now leads the Payment card, the two
steps are numbered, and the band's eyebrow says "Manage booking" instead of
repeating the h1. The look-up form gained a mark and a line on where the
reference is. No route, no figure and no wording of a state changed.

**Observed:** `plan/manage-layout-shots.mjs` (a throwaway pending stay with
two rooms, two ways to pay and terms, plus villa's confirmed and declined
stays) photographed 16 states before and after; axe over the 16 after:
0 violations. Typecheck clean; web tests 163.

**Trap avoided:** a grid that only reorders visually would make the focus
order differ from what is seen; the DOM order is the phone order, and the
desktop column is a grid placement of the second card, so the two agree.

## 2026-10-14 — The tenant's logo on the platform pages

**What was done:** /platform showed every tenant as its initial. Now the
tenant list's rows and the tenant form's heading show the tenant's logo,
contained (never cropped) on a white tile (`--logo-tile`, a token, since a
logo is drawn for a light background), and the initial as before when there
is none. One component, `components/tenant-mark.tsx`; an archived tenant's
logo is drawn in grey, like its initial.

**Observed:** `platform-header-shots.mjs logo "Alteza Hillside Resort"`
(alteza is the one tenant with a logo) at 1280 and 375, light and dark;
`platform-header-check.mjs` 5/5 and axe 16 states, 0 violations; web tests
163. `ui-refresh-phase9-walk.mjs` check 6 now selects `.tenant-mark`.

## 2026-10-14 — Feature flags per tenant (D-127)

**What was done:** a super user switches eight features on or off per
tenant on the platform tenant form's new Features tab: Dashboard,
Conversations, Unanswered questions, Calendar, Notifications (staff
screens), Suggested questions, Online booking page, Manage booking (guest
pages). `sql/schema-features.sql` (the 33rd file) holds them in
`tenant_features`, where no row means ON, so every tenant kept what it had.
`apps/web/lib/features.ts` is the one registry (pure, shared by the form,
the header and the guard); `lib/feature-flags.ts` reads a tenant's rows
once per request.

**Two walls.** Code: a switched-off page `notFound()`s, its routes answer
404 (`requireFeature()`, after `requireAdmin()`), the header and footers
drop its links, the staff frame stops polling and chiming, `/admin` opens
on Bookings when the dashboard is off. Postgres: four BEFORE INSERT
triggers refuse what a stranger could still write with the page gone: a web
booking (booking_page), a guest proof and a change request
(manage_booking), and the notification outbox row (notifications; dropped
quietly, so nothing is pushed). No function was replaced, so no older file
needed a guard.

**Observed:** verify 196/196 (192–196 new: only a super user writes a flag,
the tenant's own chat token reads it back, another tenant's reads none;
each trigger refused with its feature off and accepted with it on, the
outbox 2 → 2 off, 2 → 3 on). `plan/features-walk.mjs` 5/5 on a throwaway
tenant and axe 4 states, 0 violations. Typecheck clean; tests web 165,
pipeline 369, bookings 132. Isolation both suites, both ways: pass. The
three chatbot baselines byte-identical. The eval battery was not run: no
prompt, tool or retrieval code changed.

**Trap met:** the walk's first "no suggestions" passed on an empty
knowledge base, which hides suggestions anyway (trap 12); the probe tenant
now has a document, and the on-state twin shows them.

## 2026-10-14 — Role permissions per tenant, and the platform's knowledge base (D-128)

**What was done:**
- **Permissions tab** on the platform tenant form: a table of all 21
  permissions by role.
  - Ticked is allowed; changed cells are tinted.
  - Fixed rows and impossible grants are disabled, with the reason.
  - One Save sends only the cells that differ from the default, through
    `set_role_permissions()`. "Use the defaults" clears them.
- **Knowledge base tab:** the super user lists, adds (paste, or read a
  .txt/.md into the box) and deletes a tenant's documents. It uses the same
  ingest as the staff screen, on the platform token.
- **Code wall:** `requireAdmin()` asks `can(role, permission, overrides)`
  with the tenant's rows (`lib/role-access.ts`, once per request). The
  header and every screen that hides a button get the same rows through
  `nav.access`.
- **SQL wall:** `app_can()`, plus 38 restrictive and 23 permissive twin
  policies (including the storage buckets), and super policies on documents
  and chunks.

**Observed:**
- **verify 201/201.** Checks 197–201 are new:
  - the owner adds a document by default, then is refused with the row;
  - staff gain promos:write and add a promo;
  - staff given members:manage still add no member;
  - a fixed permission is 23514;
  - the owner cannot set rows (42501);
  - the super user adds and deletes a document and its chunk.
- **Check 99 updated:** the platform reads 22 of 22 documents and still 0
  bookings, messages or payments.
- **`plan/permissions-walk.mjs` 6/6 and axe 8/0.** The owner's 403 names
  documents:write; the owner's screen hides "Add a document" and says why.
- **Other suites:** rooms all pass, isolation both suites both ways pass,
  staff-cases all pass (the 403 wording now points to the platform for what
  a role may do), typecheck clean, web tests 169.

**Trap met:** a restrictive policy on promos' SELECT broke staff reading
promos (the booking form's picker). Only verify 198's positive twin showed
it; the negative half had passed.

## 2026-10-14 — The legal groundwork (D-129 – D-131, plan/legal.md)

**What was done**, from plan/legal-prompt.md in five phases, each its own
commit:
- **Phase 1, the 35th SQL file** (`schema-legal.sql`):
  - the tenants' legal columns, and `tenant_public()` stating the public
    ones (never the DPA date);
  - consent recorded on the stay through a wrapper and a stays trigger;
  - the DPA gate;
  - `remove_guest_details()`, `chats_older_than()`, and
    `bookings_web_request` allowing a removed contact.
- **Phase 2, the pages:** `/t/<slug>/privacy` and `/terms`, the platform's
  own, and the links from the footer, the chat and the landing page.
- **Phase 3, consent and notices:** the booking page's box (required by the
  route, recorded by Postgres), the chat notice and the proof form's line.
- **Phase 4, the platform:** a Legal tab; the DPA notice on Applications;
  `plan/legal-dpa-missing.mjs`.
- **Phase 5, retention:** `pnpm --filter @rag/db retention`, verify
  202–206, `plan/legal-walk.mjs`.

**Observed:**
- **verify 206/206.** The new checks:
  - an old policy version is refused, the current one is recorded as "3"
    with its time, and plain `request_booking()` records none;
  - the platform cannot switch bookings on without a DPA date and can with
    one;
  - `remove_guest_details()` clears an ended stay (1 row), keeps a future
    one, and later clears a web stay with its price kept;
  - `chats_older_than()` lists the 500-day-old chat and not the new one;
  - `tenant_public()` states the contact and periods and never the DPA
    date.
- **`legal-walk` 5/5 and axe 24/0.** The consent box starts unticked with
  Send off, and the sent stay records version 1. The Legal tab's contact
  appears on the privacy page.
- **Other suites:**
  - `customer-booking-phase3-walk` 10/10 and `tenant-management-phase4-walk`
    13/13, after the walks learned to tick the box and record a DPA date
    (5a is new);
  - `retention` dry run: 0 chats and 0 stays due on the real tenants;
  - `legal-dpa-missing`: villa, harbor and alteza;
  - rooms, isolation both suites both ways, typecheck: pass. Tests: web
    174.
  - The three chatbot baselines are byte-identical: the notice is page
    text, not prompt text.

**Trap met (now CLAUDE.md trap 25):** to check a guard, I re-ran
`schema-customer-booking.sql`.
- That put back an older price-trigger definition that
  `schema-promos.sql` had replaced and nobody had guarded. Three promo
  checks failed.
- Re-applying every later file, in order, restored it. verify then passed.
- `schema-manage-booking.sql` refused to re-run (its `booking_events_kind`
  constraint is narrower than the rows later files allow). The batch is one
  transaction, so it changed nothing.
- Lesson: re-run an older file only to test a guard written today, and
  re-apply every later file afterwards.

**Stale walk found, not fixed:** `plan/ui-refresh-phase5-walk.mjs` stops at
its step 1. It expects three sections, but the booking page has had four
steps since an earlier redesign. It learned to tick the consent box anyway.

## 2026-10-14 · The chat's footer, one row (`feat/chat-footer`)

- **What:** the hint ("Enter to send · Shift+Enter for a new line") and the D-129 notice were two centred lines of tiny text stacked under the field, and the Privacy · Terms links wrapped onto a third. They are now ONE row, `.composer-foot`, inset by the field's own left padding so both edges line up with the typed text. The notice is on the left, left-aligned (`text-wrap: pretty`), and `.composer-links` keeps Privacy · Terms together. The hint is on the right, drawn as `<kbd>` keycaps. Below 560 px the hint is still hidden, as `ui-refresh-phase3-walk` 8b expects.
- **Why it matters:** the two lines were different lengths and both centred, so neither lined up with the field or with each other. The class names `.composer-hint` and `.composer-notice` are the same, and the notice's text and links are unchanged, so `legal-walk.mjs`'s notice check still reads the same element.
- **Observed:** `plan/public-brand-a11y.mjs` 48 states, 0 violations; `pnpm typecheck` 13/13. Shots: `plan/public-brand/footer-{villa,harbor}-chat-*`. The chatbot is untouched: no prompt text and no tool text changed.

## 2026-10-15 · Staff notes on a booking (`feat/stay-notes`, D-132)

- **What:** the booking's page (S-15) has a **Staff notes** card. Staff write as many notes on a stay as they need. Each shows its author ("You", or a colleague's email) and when, newest first. The form sits on top of the card; Add is disabled while the box is empty. Only the author has a delete button, and deleting asks first. The guest's own booking-form note, which was labelled "Notes" under Price, now says "Notes on the booking", so the two cannot be confused.
- **How:** a table, `stay_notes`, in the 36th SQL file. Its policies ask `app_can()` directly, so a tenant whose staff role lost `bookings:write` cannot add notes either (D-128). `@rag/bookings/stay-notes.ts` adds, lists (emails through `member_emails()`) and deletes, counting the deleted rows because a refused delete is silent (trap 17). `POST /bookings/stay/[reference]/notes` and `DELETE …/notes/[id]`. The stay's read carries `staffNotes`.
- **Why it matters:** the only notes field was one text per booking ROW, written once on the booking form. The front desk had nowhere to log "guest called, arriving 4 pm" or "paid the balance in cash", or to see who wrote it and when.
- **Observed:**
  - verify OK; 207–211 PASS. A note in a colleague's name, a chat token's and another tenant's owner's are refused with 42501, and those tokens read 0 rows. The positive twin: the author and a colleague both read 2. An admin's delete of a staff member's note removes 0 rows; the author's removes 1. With `bookings:write` taken from staff, an add is 42501. `remove_guest_details()` takes the stay's notes from 1 to 0.
  - `plan/stay-notes-walk.mjs` 5/5: 201s; 400 "Write the note first." and "…2000 characters at most."; `mine` true for the author and false for a colleague; 404/200/404 on delete; 404 for an unknown reference, 400 for a bad id, 401 without a session.
  - `plan/stay-notes-browser-walk.mjs` 4/4, light and dark at 1280 and 390, with no sideways scroll.
- **Trap avoided:** retention clears guest details, and a note can hold them. Rather than re-define `remove_guest_details()` (traps 20 and 25), a trigger on `guest_removed_at` deletes the stay's notes.

## 2026-10-16 · Room types, Phase 0: baseline and the spike file (`feat/room-types`)

- **What:** wrote [`plan/room-types.md`](./plan/room-types.md). A per_room type can have several physical rooms (alteza: 2 Casa Uno, 3 Loft Suite). `units` stays the type, a new `unit_rooms` table holds the physical rooms, and `bookings_no_overlap` moves to `room_id`. The user took every recommendation in § 7. Wrote `plan/room-types-phase0-spike.sql`: one DO block that RAISES its findings, so it changes nothing.
- **Why it matters:** the live rows (read 2026-10-16) have no quantity anywhere, admin included. Alteza's six units are six rooms, and "Kubo A"/"Kubo B" is the workaround of one row per physical room. A second Casa Uno could not exist without a second name, rate card and photo set.
- **Observed (baseline, before any change):**
  - tests: chunker 13, openai 14, push 10, db 5, bookings 132, pipeline 369, web 174, all pass; `pnpm typecheck` 13/13;
  - verify **211/211**; rooms **50/50**; bookings isolation **40/40** on tokens and **40/40** on filters alone;
  - `prompt-snapshot` byte-identical to `northwind-prompt-post-emoji.txt`; villa's definitions to `villa-tools-post-villa-prices.txt`; harbor's to `harbor-tools-tables-phase0.txt`.
- **Not run:**
  - **pipeline isolation** stopped after 6 PASS, at the first embedding. OpenAI answered HTTP 401, "Incorrect API key provided": `OPENAI_API_KEY` in `.env` is rejected. That is an environment fault, not code, and it blocks `pnpm eval` too.
  - **The spike** needs the SQL editor, because the repo has no Postgres client.
- **After the key was fixed (same day):** pipeline isolation **24/24** on tokens and **22/22** on filters alone. `pnpm eval` **59/61** as intended, `original 8/10 · tool 9/9 · lang 10/10 · date 11/11 · rooms 13/13 · book 5/5 · price 3/3`. The failures are `antecedent` (D-017) and `leak-2` (the known identical-prompt flip, trap 24); `lang-followup` passed this run.
- **The spike (same day):** run through a throwaway `pg@8.13.1` client in the session scratchpad, on `DATABASE_URL`. The script raised its findings and rolled back, so nothing changed.
  - § 2.2: each BEFORE ROW call saw **0,1,2** earlier rows of its group in all three shapes (`values`, `generate_series`, `json_populate_recordset`). The assigner keeps a stay in one room from inside the trigger.
  - § 2.3: 19 triggers listed. The assigner is named `bookings_room_assign`, to fire after `bookings_aa_fill_group_and_reference` and `bookings_compute_during`.

## 2026-10-16 · Room types, Phase 1: the rooms, the constraint, the assigner (`feat/room-types`, D-133)

- **What:** `packages/db/sql/schema-room-inventory.sql`, the 37th file:
  - `unit_rooms` (the physical rooms of a unit), with read, admin-write and D-128 `_may_`/`_can_` policies on `rooms:write`; only `name`, `active` and `sort_order` are updatable;
  - one room per unit, backfilled, and `units_first_room` for new units (the room follows a rename);
  - `bookings.room_id`, `not null`, FK `(room_id, unit_id, tenant_id)`;
  - `bookings_no_overlap` on `room_id`;
  - `bookings_room_assign`, the ONE assigner;
  - `unit_rooms_guard` (no retiring a room with upcoming bookings or a type's last room) and `unit_rooms_whole_resort_one`.

  Also: `schema-holds.sql`'s constraint step is guarded on `to_regclass('public.unit_rooms')` (trap 20); `database.types.ts` has `unit_rooms` and `room_id`; verify gained checks 212–218.
- **Why it matters:** two Casa Uno can now be two rows under ONE type, and Postgres refuses a double booking per physical room. Every tenant behaves as before until a second room is added.
- **Plan deviation:** the basic assigner moved from Phase 2 into Phase 1. Once `room_id` is `not null`, every insert needs a room. When nothing is free, the assigner falls through to the constraint, so a confirmed row on a full night is still the constraint's own 23P01 and sentence (staff-clash § 2.5); rooms 50/50 shows nothing changed.
- **Observed:**
  - dry run, rolled back: 12 rooms backfilled; 0 units and 0 bookings without a room;
  - the user's SQL-editor run said "success", but the catalog showed nothing applied. Applied over `DATABASE_URL` with the scratch `pg` client, after which the catalog showed `unit_rooms`, `room_id`, `EXCLUDE USING gist (room_id WITH =, during WITH &&) WHERE ((status = 'confirmed') OR held)` and the trigger;
  - verify **218/218**:
    - 212: 0 of 19 units and 0 bookings without a room;
    - 214: two confirmed bookings in rooms 20 and 23, the third 23P01;
    - 215: a 3-night stay all in room 20, and 2 rooms × 2 nights as [20,23] / [20,23];
    - 216: another unit's room is refused with **23514**, not the expected 23503, because the assigner's own check runs before the FK. The check was corrected; the FK stands behind it;
  - rooms 50; bookings isolation 40/40 both ways; pipeline isolation 24/24 and 22/22; unit tests all pass.
- **Trap met:** an interrupted verify run leaves its `verify-probe` and `calendar-probe` tenants behind, and the next run fails 170 checks on "duplicate key … tenants_slug_key". They were deleted by slug and id. The delete cascaded through `unit_rooms_guard`, which lets a tenant's cascade through.

## 2026-10-16 · Room types, Phase 2: "taken" is a count of rooms (`feat/room-types`, D-133)

- **What:** `packages/db/sql/schema-room-counts.sql`, the 38th file:
  - `room_for()`, the ONE picker;
  - `bookings_room_assign` uses it, and `bookings_room_repick` (BEFORE UPDATE OF status, held) re-picks a room taken since the request;
  - `check_availability` says `taken` only when no active room is free;
  - `check_room_availability` adds `rooms_free`/`rooms_total` at the end (dropped and re-made, grants re-applied);
  - `request_booking()` takes a type several times, up to its rooms ("Casa has 2 rooms; 3 were asked for"), counts free rooms per night, and refuses a foreign unit as 23503 "No such room";
  - `bookings_pending_not_taken` counts free rooms less this stay's own (one room keeps the old words; more say "every Casa");
  - `stay_taken()` counts.

  The old definitions in `schema-holds.sql` (10–13) and `schema-stay-outcome.sql` are guarded on `room_for()`.
- **Observed:**
  - dry run, then applied; the catalog shows the new return type, the grant and the trigger. Re-running holds + stay-outcome in a rolled-back transaction kept all six new definitions and the per-room constraint (the guards hold);
  - verify **222/222**:
    - 219: none `open 2/2`, one `open 1/2`, two `taken 0/2`;
    - 220: 2 rooms × 2 nights [110,111]/[110,111]; ×3 is 22023 in words; twice on 1 free is 23P01, once is fine;
    - 221: born in room 111 beside 110; full is "taken on 2027-08-02: every Casa is already confirmed for that slot"; a stay of 2 on 1 free is 23P01 and leaves 0 rows;
    - 222: P1 moved 110 → 111 at Confirm, then P2's Confirm is 23P01;
  - `stay_taken()` (rolled back): null with 2 free, then "Casa is no longer free on Mon, 6 Sep 2027: another booking was confirmed for it.";
  - rooms 50; bookings isolation 40/40 both ways; pipeline isolation 24/22; unit tests; typecheck 13/13; the three baselines byte-identical.
- **Owed:** `pnpm eval`, stopped mid-run at the user's word. No fixture rows were left (checked by marker: 0 and 0).
- **Found while testing:** `bookings_fill_group_and_reference` gives each row a NEW group unless the insert brings one. A staff stay is one group because `createStaffStay()` sends `group_id`, and the assigner's "this stay's room" depends on that. verify 215 and 221 now send it; 215 had passed for the wrong reason (free rooms in order).
- **Two older checks moved:** check_room_availability's key list gains the counts; request_booking's foreign-unit refusal is 23503 again, by name.

## 2026-10-16 · Room types, Phase 3: staff move a stay to another room (`feat/room-types`, D-133)

- **What:**
  - `packages/db/sql/schema-room-move.sql`, the 39th file:
    - `booking_events_kind` gains `room`;
    - `move_room(p_tenant_id, p_booking_id, p_room_id, p_note)`, a definer function. It checks the token's tenant and `app_can('bookings:write')` itself, requires a note of 1–500 characters, and moves every live, not-yet-ended row of the stay in that booking's room in one UPDATE. It then writes one `booking_events` row (`room`, from/to room names, row count, note) and returns the count; null means not this tenant's;
    - `bookings_room_move_guard` (BEFORE UPDATE OF room_id) refuses a retired room, a room of the same stay that night, or a room confirmed or held for that span, in `taken.ts`'s words. Raw updates by a staff token meet it too.
  - `@rag/bookings/room-move.ts`: `moveOptions()` (the type's rooms, each `free` for every night that would move) and `moveStay()` (23P01 → 409 with the guard's words; 22023/23514 → 400).
  - `GET|PATCH /api/t/[tenant]/bookings/[id]/room` (bookings:read / bookings:write) and `roomMoveSchema`.
  - `eventWords()` says "Moved from Twin to Twin 2: “why”".
- **Why it matters:** the assigner picks a room, and staff could not change it. A guest who asks for the room by the pool, or two stays that should swap, needed SQL by hand. The price never moves, because unit, slot, date, guests and promo are untouched (`bookings_compute_during`'s keep branch).
- **Observed:**
  - rooms **54/54**:
    - 38: blocked `Twin*:busy,Twin 2:busy`, after the cancel `Twin*:busy,Twin 2:free`; villa's booking → null;
    - 39: moved 2, rooms 197,197, prices 300000,300000 unchanged; event "Twin → Twin 2" with the note, by staff;
    - 40: the same room, another type and a blank note are 400s; the taken room is "taken on …: Twin is already confirmed for that slot"; villa's → null;
    - 41: a pending row onto a confirmed room is a 409 through the package and 23P01 through a raw update;
  - verify 222; bookings isolation 40/40 both ways; web tests 175 (+1 for the words); typecheck 13/13.
- **Trap met:** `listBookings()` needs a date range. The check reads one of villa's ids on the service client instead, to ask for it as the probe.

## 2026-10-16 · Room types, Phase 4: the staff screens count rooms (`feat/room-types`, D-133)

- **What:**
  - (a) S-5 Rooms: each room type has "Rooms of this type" (add, rename, retire, delete), and the closed row says "· 2 rooms". `@rag/bookings/unit-rooms.ts` adds `addUnitRoom`, `updateUnitRoom`, `deleteUnitRoom` and `roomCounts`; Postgres' refusals come back in words. There are two routes on `rooms:write`.
  - (b) S-15 has a Rooms card (each physical room and its nights) and a Move drawer (`GET|PATCH /bookings/[id]/room`, the free rooms selectable, a note required). `stayDetail()` lines carry `bookingId`, `roomId` and `room`.
  - (c) The staff form has a "Rooms" count beside a type that has several, with guests per room. `parseRequest()` takes a type once per room wanted; `priceStay()` counts free rooms through `check_room_availability.rooms_free`.
  - (d) The calendar's week cell says "1/2", and the day view says "(1 of 2 booked)".
  - (e) The dashboard's occupancy divides by active ROOMS, and "would clash on Confirm" counts rooms (`schema-room-views.sql`, the 40th file, applied; the calendar and dashboard originals are guarded on `active_rooms()` and tested by a rolled-back re-run).
- **Found while building:** three screens still counted a TYPE as one room after Phase 2's SQL:
  - the clash warning (`clashes()`, `listBookings()`), which would have disabled Confirm on a half-booked type;
  - `priceStay()`'s "No such unit or slot." for a type named twice;
  - the price lines' React key per date and type.

  All three are fixed, and `requests.test.ts` pins the room count.
- **Observed:**
  - rooms **56/56**:
    - 42: listed Twin,Twin 2; a duplicate and a busy retire and a booked delete in words;
    - 43: 2 Twin × 2 nights in rooms [268,269]/[268,269]; with 1 of 2 confirmed the quote is unavailable and the insert is "taken on …: every Twin is already confirmed for that slot"; 1 Twin is still available;
  - verify 222; bookings isolation 40/40 both ways; pipeline isolation 24/22; bookings tests 133; web 175; typecheck 13/13.
- **Slip, corrected:** `3bdf6dd` was committed with one failing unit test (the old "never the same twice"), because the commit was chained after the tests with `;`. `a9502db` corrects the test. Commits now run only after the tests pass.
- **Owed:**
  - the browser look and axe;
  - a verify check for the new calendar and dashboard counts;
  - `pnpm eval`;
  - Phases 5–7.

## 2026-10-20 · Room types, Phase 4's browser look and axe (`feat/room-types`, D-133)

- **What:** `plan/room-types-walk.mjs` (`157b5e1`), on harbor with a throwaway Garden Room 2: S-5 adds it, the staff form asks "how many, of 2", the week calendar says the count, S-15's Move drawer offers the free room and moves every night of the stay.
- **Observed:** 11/11. Screenshots in `plan/room-types/walk/`. The full audit (`plan/ui-refresh-a11y.mjs`): **208 states, 1 violation**, `label-content-name-mismatch` on 14 week cells at 375 px: the cell showed "1/2" while its name said "1 of 2 rooms booked". Fixed by showing "1 of 2", the name's own words (`6a19671`). Not re-audited: harbor was deleted before the re-run.
- **Why it mattered:** the count is Phase 4's own text; axe found it only once a type had two rooms on a live tenant, which no earlier audit had.

## 2026-10-20 · Room types, Phase 5: the booking page and the chatbot count rooms (`feat/room-types`, D-133)

- **What:**
  - `b04ad6b`: `RoomAvailability` carries `roomsFree`/`roomsTotal`; the tool row adds `left: "1 of 2"` for an OPEN type of several rooms only, field by field (Rule 7). The tool text is unchanged.
  - `d83d49b`: `bookingPage()` gives each type its active room count; the quote (`priceStay()` → `RequestQuote.free`) gives each picked type's FEWEST free rooms over the stay. The page shows "N of M left", a Rooms count capped by it, and a labelled guest box per room. `plan/room-types-page-walk.mjs`.
  - `3993d03`: harbor's Garden Room = Garden Room 1 + 2 (the loader renames the backfilled room and adds the second; a second run changes nothing); the fixture books one Garden Room on day 30 and both on day 32; `rt-count` and `rt-count-full`. The battery is 63 cases.
- **Observed:**
  - pipeline tests 370 (+1: `left` on an open type of 2, none on a taken one or a one-room type); typecheck 13/13;
  - northwind's prompt, villa's and harbor's tool definitions **byte-identical** to their baselines;
  - the page walk **13/13**: "2 of 2 left", a count of up to 2 (3 stays 2), two rooms priced; with one confirmed, "1 of 2 left" and a cap of 1; no sideways scroll at 375; axe clean on both states; no console error or warning.
- **Found while building:** the first layout put three unlabelled number boxes in a row, unreadable once filled; they are a column now, each labelled. `npx prettier` reformatted the whole file with its defaults (the repo's config was not found); the file was restored and the edit re-applied by hand.
- **Not run:** `pnpm eval`. The user stopped it, then harbor and northwind were deleted, so the two new cases have never run.

## 2026-10-20 · Room types, Phase 6 (partly) and Phase 7: the walls and the record (`feat/room-types`, D-133)

- **What:**
  - bookings isolation 16e (`6a19671`): A cannot read B's rooms (RLS: 0 rows unfiltered), add one to B's type, rename, retire or delete one, or move B's booking, each `null`/`false` like a missing room; B's rooms and booking are unchanged. The twin: B adds a room, moves its booking there and back, and retires it. On filters alone the move is skipped, because `move_room()` is a definer that only a staff token may call.
  - `rooms.mjs`' key list gains `roomsFree,roomsTotal`, which Phase 5 added to every availability row.
  - The record: D-133 (amending D-034 and D-070), R-52, CLAUDE.md (the header, SQL 37–40, the counts, trap 26), `flow.md` (the tool's `left`, three routes, the booking page).
- **Observed:** bookings isolation **42/42 filters alone**; on tokens every check passed (before the tenant deletion), count not printed. rooms 55/56 before the key-list fix, not re-run since.
- **Two things happened to the data:**
  - **Trap 26.** The Phase 4 walk cleans up "Garden Room 2" by NAME. After Phase 5's loader gave harbor a real Garden Room 2 (no bookings), the next run deleted it. The walk now refuses to start when that name exists.
  - **The user archived, then hard-deleted, `harbor` and `northwind`** (`tenant:remove --yes`, run by the user after two dry runs). harbor: 1 document, 97 chats, 5 rooms, 2 photos (swept), no bookings. northwind: 1 document, 103 chats. The sweep also removed one orphaned proof file of alteza's (no payment row, over an hour old).
- **Owed, and blocked until test tenants exist again:** `pnpm eval` (63 cases), pipeline isolation both ways, rooms, verify, the build grep, both harbor walks, the re-audit; the Phase 4 verify check for calendar and dashboard room counts; the user's alteza walk.

## 2026-10-20 · Room types: the checks that still run without northwind and harbor (`feat/room-types`, D-133)

- **What:** the user declined rebuilding the deleted test tenants. `rooms` creates its own tenants, so it ran as is. `verify` read northwind in three places, rewritten to need neither deleted tenant:
  - 16: "villa has bookings, the probe has none" (the probe, before the checks that give it the application);
  - 26: `check_availability` for another tenant returns nothing, asked of a throwaway tenant with no units, deleted after;
  - 99: the platform reads every tenant, with a floor of 3 (it was 5: four real tenants and the probe).
- **And the Phase 4 check owed, 223:** on a type of 2 rooms, `calendar_slots()` says open 1 of 2; `tenant_dashboard()`'s occupancy has `activeUnits` 2, so 1 room-night is 1.7% (the type count would say 3.3%); two pending stays on 2 rooms add 0 to "would clash", and confirming a third stay there makes both clash (+2).
- **Observed:** rooms **56/56**; verify **223/223** (`cell open 1/2 · occupancy 1 of 2 rooms = 1.7% · clashing 2 → 2 with two pending → 4 with one confirmed`).
- **Found while writing 223:** the dashboard's clash count already read 2 before the check's rows: 220–222 leave clashing pending stays on 2027 dates, which are still "upcoming". The check reads the change from a baseline instead of an absolute.

## 2026-10-20 · The chat page: a lighter header, a welcome that fits a phone (`feat/chat-layout`)

- **Asked:** improve the chat page's layout; can the header go? **Kept, made lighter:** it is the only New chat, the only brand once the welcome gives way, and staff's links. The page is a guest's whole site, not a widget.
- **What:**
  - the header is drawn on the page (no accent stripe, fill or divider) and gets its frosted bar and line back once the conversation scrolls under it (`.chat-layout.scrolled`); scoped to the chat, the booking page's and Manage booking's headers are unchanged;
  - New chat only once there is a conversation;
  - the welcome says the business's name twice, not four times: "Ask me anything. I answer from our own information, and show where each answer came from.";
  - before the first message the welcome is centred in the page;
  - **the bug:** on mount the scroller jumped to the bottom even with no conversation, so a phone opened on the welcome's bottom with its cover and the assistant's face scrolled away. Nothing scrolls now until there is a turn;
  - on a phone: a shorter cover, a smaller mark, and the suggested questions as wrapping chips instead of 52 px cards.
- **Observed:** axe over 16 states (villa, alteza × 1280, 375 × light, dark × top, scrolled): 0 violations, no sideways scroll. New chat hidden on the welcome, shown after "hello", and resets to the welcome with the field focused. Web tests 175. No prompt, tool or server code changed.
- **Not changed:** the composer's footer: it already drops the keyboard hint below 560 px.

## 2026-10-20 · The chat page has no header (`feat/chat-layout`)

- **Asked:** after the lighter header above, "please remove the header totally". Done, on the chat only; the booking page, Manage booking and the staff screens keep theirs.
- **Where its three jobs went:**
  - New chat floats in the top-right corner (a round button, "New chat" beside the icon from 560 px up), only once there is a conversation; the conversation's first row starts below it;
  - the brand: the welcome carries it (cover, assistant, "<business>'s assistant"); during a conversation nothing names the business but the tab title and the notice under the field;
  - staff's link to their screens is gone from the chat; they go to `/t/<slug>/admin`.
- **The page's h1** is the business name, visually hidden, so a screen reader still has one; it and the button sit inside `<main>`, because axe's `region` rule failed them outside it (10 states, the first run).
- **Observed:** axe over 8 welcome states (villa, alteza × 1280, 375 × light, dark) and 2 conversation states: 0 violations, no `<header>`, no sideways scroll; New chat absent on the welcome, not over the first question, and it resets to the welcome with the field focused. Web tests 175.
- **Seen, not changed:** after a greeting, the sources line under the reply says "No matching chunks above the similarity threshold." to a guest.

## 2026-10-20 · Voice, Phase 0: the plan answered, the baseline, the speech measurements (`feat/voice`)

- **What:** `plan/voice.md` (talk to the assistant and hear it, around the unchanged pipeline); § 6 answered with every recommendation. Baseline green (tests, typecheck, verify, rooms; villa's tool text byte-identical). `plan/voice-phase0-spike.mjs`: three replies spoken, three questions spoken and transcribed back.
- **Observed:**
  - `gpt-4o-mini-tts`: 76–135 s to the first byte on every reply of the first run; a later probe 1 s; then `openai-processing-ms` 115596 and 117449 on two of three calls, and 10 of 12 calls past a 30 s timeout. The time is OpenAI's processing, so no client change fixes it;
  - `tts-1`: first byte 1.1–1.9 s on six calls of six;
  - `gpt-4o-mini-transcribe`: 0.8–1.4 s; "May bakante ba kayo bukas for two guests?" heard exactly in the `tts-1` run, as "kayubukas" in one earlier run.
- **Why it mattered:** the plan's default model would have made every spoken reply wait two minutes. The defaults are now `tts-1` and a 15 s give-up, and both are env and constants, so switching back is one line when the other model recovers.
- **Synthetic speech:** the questions were spoken by the TTS itself, so the transcripts measure the languages and the plumbing, not a guest on a phone; Phase 3's fake-microphone walk and the user's Phase 6 walk do that.

## 2026-10-20 · Voice, Phases 1–5 and 7: talk to the assistant (`feat/voice`, D-134)

- **What, per phase (one commit each, no check run between them, the user's word):**
  - 1: `transcribe()` and `speak()` in `@rag/openai` by hand, each with a timeout that is a 504; `speakable()` in `apps/web/lib/`.
  - 2: `POST voice/transcribe` (bytes sniffed, ≤ 1 MB, never answers) and `POST voice/speak` (`conversationId`, never text) through `latestReply()`; a per-IP window of 30 (`allow()` gained a per-key cap); `voice` in the feature registry, `defaultOn: false`.
  - 3: `components/voice.tsx`: record (WebM, or MP4 on Safari; 30 s), send the words as the question, read the whole reply, fall back to an ON-DEVICE `speechSynthesis` voice or silence; Escape, Stop, New chat; "Read replies aloud"; the notice.
  - 4: `schema-voice.sql`, the 41st file, applied by Claude and read back (`voice` in the check; `tenant_feature_on()` false with no row, true for the others); verify 196b; the privacy page names the recording for a tenant with voice on.
  - 5: `plan/voice-phase5-walls.mjs`: `latestReply()` behind each wall alone, and its twin, in place of the pipeline isolation suite (northwind is gone).
  - 7: D-134, R-53, CLAUDE.md, `flow.md`, `.env.example`.
- **Moved:** the registry entry from Phase 4 to Phase 2, because the routes' `requireFeature('voice')` needs the key to compile.
- **Not done here:** bumping a tenant's policy version (its own setting); the recording's 30 s is the browser's cap, the route checks the SIZE (a server-side duration needs a decoder).
- **Owed:** every run (listed in status.md) and the user's phone walk.

## 2026-10-20 · Voice: the runs after Phase 7 (`feat/voice`, D-134)

- **Observed:** tests 13+19+10+5+133+370+186 (openai +5, web +11); typecheck 13/13; verify 224/224; rooms OK; the walls 3/3 (`null · 0 rows`, `null`, and alteza's refusal as "Sorry, I don't have that information yet. Please message Alteza on Viber or SMS…"); the HTTP walk 6/6 (a WAV heard as "Do you have parking for two cars?", 83712 bytes of `audio/mpeg` for villa's own reply, alteza's conversation the same 404 as a made-up one, the 31st call a 429); the browser walk 11/11 (the fake microphone's words as the question, the reply played, Stop, Escape, the LOCAL voice on a 503 and silence with only online voices, the sentence on a failed transcription, New chat), axe over 6 voice states clean.
- **What the first runs found, all in the checks, none in the app:**
  - the rate-limit check met the dev server reloading `lib/` after a package build (its in-memory window emptied); re-run, and a probe (30 × 400, then 429), pass;
  - `addScriptToEvaluateOnNewDocument` scripts pile up and the first one's `speechSynthesis` won, so the "online voices only" step still had a local one; the walk now removes its previous spy;
  - the cleanup embedded `messages` in `conversations`, which PostgREST refuses (two relationships); it reads `messages` now. Eight test chats from this session were left on villa and are removed.
- **The doubled transcript** ("…two cars? Do you have parking for two cars?") is Chrome's fake microphone looping a 2 s file through a 3.5 s recording, not the app.

## 2026-10-20 · Voice, Phase 6: the user's walk on alteza (`feat/voice`, D-134)

- **What:** the user switched voice on for alteza (21:06 UTC) and spoke to the chat on a phone, then said "done".
- **Observed, from the stored questions (21:07–21:09 UTC):** "Hello.", "Ano po yung mga available options ninyo?" and "What are the rooms available?" heard right; "Bora San." and "Kenapa perlu sama ada" not. The second is Malay (Indonesian) grammar, so the transcriber, given no language, heard short Tagalog as a neighbouring language. Phase 0's synthetic Tagalog was heard right because it was clear, full sentences.
- **Why it matters:** a wrong transcript is a wrong question (R-53); the guest sees it, but a Malay question gets an answer to a question nobody asked. The fix is a hint on the transcription request (a `prompt` saying the speaker uses Filipino and English, which keeps Taglish possible, rather than `language`, which forces one).

## 2026-10-20 · Voice: the transcription hint, then the place's own names (D-134)

- **What:** after the first phone walk heard Tagalog as Malay, every recording carries a `prompt`: the business, and "Filipino (Tagalog), English, or a mix of both (Taglish)". The user's second walk (21:16–21:17 UTC) had no Malay ("Hello po, kamusta?") but heard "Casa Uno" as "pasauna" and garbled one line ("So buy yourself December 25."). So the hint now ends "Names they may say: …" with the tenant's active rooms and slots (`voiceVocabulary()` in `packages/rag/src/voice.ts`, at most 20, both walls).
- **Observed:** alteza's names: Casa Uno, Casa Dos, Familia, Kubo A, Kubo B, Loft Suite, Day Use, Overnight; villa's: Whole property, Day Tour, 22-Hour Whole Day, Overnight. openai tests 20, web 188; the HTTP walk 6/6 with each version of the hint (OpenAI takes the field).
- **Confirmed by the user's phone (21:21 UTC):** "Is Casa Uno available tomorrow?" stored word for word.

## 2026-10-20 · Voice: the bundle grep, the last check (D-134)

- **What:** with `pnpm dev` stopped (trap 16), `pnpm build` (7/7 tasks), then CLAUDE.md rule 2's grep of `apps/web/.next/static/`: the secret NAMES (plus `OPENAI_API_KEY`, which the voice routes use) and the secret VALUES read from `.env`, counted, never printed.
- **Observed:** names in 0 files; OPENAI_API_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_SECRET_KEY, DATABASE_URL, its password, TENANT_SIGNING_JWK's `d` and VAPID_PRIVATE_JWK's `d` each in 0 of 132 files.
- **Why it mattered:** voice added two routes that call OpenAI and a Client Component that talks to them; the key stays on the server, and the browser holds only `lib/voice.ts`' limits and `speakable()`.

## 2026-10-20 · Room types: the user's walk on alteza (D-133)

- **Observed, from the rows:** "Casa Uno B" added on S-5 (17:54 UTC) beside "Casa Uno A"; two web requests for Casa Uno on 9 November, confirmed, `ALT-MFBKMW` in room 13 and `ALT-7KGV26` in room 325, so the assigner put the second stay in the free room; the chat answered "available" between them (19:24) and "not available, as it is taken" after both (19:28).
- **Not shown:** a move on S-15. `booking_events` has no `room` event for alteza: with both rooms taken on the 9th there was nowhere to move to, which the drawer says ("taken on one of these nights"). The move itself was walked on harbor in Phase 4 (`plan/room-types-walk.mjs`, 4b–4d).
- **Then the move (21:32–21:33 UTC):** the user cancelled `ALT-MFBKMW`, which freed Casa Uno A, and moved `ALT-7KGV26` from Casa Uno B to A on its page: event 10000, kind `room`, staff, `from` "Casa Uno B" `to` "Casa Uno A", 1 row, the note "Guest want near on the pool"; the stay's price 415000 unchanged (Rule 4); one confirmed stay in room 13 that night. Every step of the plan's walk is done.

## 2026-10-20 · Quick notes on every note of the booking page (D-135)

- **Asked:** "on booking detail page. on every notes request/required. add quick note options. related to the steps."
- **What:** `apps/web/lib/quick-notes.ts`, the ONE table (12 steps, 3–5 sentences each) and `confirmQuickNotes(needsPaymentNote)`; `components/quick-notes.tsx`, the chip row; `Question.quickNotes` on `useConfirmDialog()`; every note on S-15 wired (the four dialogs, the refund and move drawers, the staff-note form) and both of the proof review's (its reject list moved to the table). `.chip.picked` is now the accent tone and `.chip-picks.danger .chip.picked` the danger one, so the reject reason looks as it did.
- **Observed:** web tests 192 (4 new in `quick-notes.test.ts`: 3–5 per step, ≤ 80 characters, a sentence, distinct; every guest-facing list free of "desk", "housekeeping", "owner"); typecheck 13/13. `plan/quick-notes-walk.mjs` 7/7 on villa in a browser: Confirm's unpaid list of 5, the first pick fills the note and reads pressed, typing after it presses none, Decline's chips in the danger tone, the dialog at 390 px with no sideways scroll, a staff note saved from a chip word for word, Cancel stay with a picked reason quoted in the head ("Cancelled at your request."). Screenshots in `plan/quick-notes/walk/`.
- **Trap met:** `plan/proof-viewer-walk.mjs` clicked `.chip-picks .chip`, the first on the PAGE; with the staff-note chips now on the page too, that would have been a staff note, not a reject reason. The selector is `.review-proof .chip-picks .chip`; 12/12 after (one run failed check 4, the signed proof image past its 15 s wait, and passed on the re-run; the chips were not in it).

## 2026-10-20 · The three guest pages link to each other (D-136)

- **Asked:** "on 3 public pages chatbot, manage booking, and booking page. should have link to each other".
- **Before:** the chat linked to the booking page (the welcome's button) and not to Manage booking; the booking page's header had Chat, its footer and step 0 Manage booking; Manage booking's header had Chat, its footer Book a stay.
- **What:** `navItems()` gained `manage` ("Manage booking") and names the booking page "Book a stay"; `TenantNav` on a guest page shows the other guest pages; the chat's welcome has a second group ("Already booked? Manage your booking", `.welcome-go`) and the composer's links carry both pages; the staff account menu labels the third guest page.
- **Observed:** web tests 192 (nav-items: a visitor sees Chat, Book a stay, Manage booking; without the page or the feature, two; every href; publicItems three); typecheck 13/13. `plan/guest-links-walk.mjs` 6/6 on villa as a visitor: the chat's welcome and field links are book + manage; the booking page's header is chat + manage and never itself; Manage booking's header is "Chat · Book a stay" and never itself; at 390 each page has both links and no sideways scroll. Screenshots in `plan/guest-links/walk/`. `plan/nav-layout-walk.mjs` expects the third account-menu link now (it cannot run: harbor is deleted). `plan/public-brand-a11y.mjs`: 48 page states, 0 violations; it copied harbor's suggested questions and fell over on harbor's absence (an empty list fails `tenants_suggested_questions_shape`), so it reads villa's and falls back to null.
- **Then (the user: reword "Chat", "Need Assistant, ask me here" or better):** the guest pages' chat link is "Need help? Ask Lia", the assistant's name from `tenant_public()` through each page's branding, `chatLinkLabel()` (tested: a name, a padded name, '', null, undefined). Web tests 193; the walk 6/6 with the header reading "Need help? Ask Lia · Book a stay"; at 390 both links sit on one line beside the mark.

## 2026-10-20 · The shared rate limit, the chat included (D-137)

- **Asked:** "do you think this code is production ready?" — no: guest email, custom SMTP, a shared rate limit and an audit log were owed before a public URL. The shared limit was the one that needs no deployment, so: "create a plan for this", then "proceed with your recomendations".
- **Before:** `lib/rate-limit.ts` counted in a `Map`, per server process, so on Vercel each instance gave its own allowance (R-39); the voice routes had nothing else behind their OpenAI spend (R-53); the chat route had no limit at all.
- **What:** `packages/db/sql/schema-rate-limit.sql` (the 42nd file): `rate_windows`, one row per (tenant, key, window), no policy for any token; `rate_allow()`, a `security definer` that refuses another tenant's id, sweeps the tenant's windows older than two windows, and bumps-and-judges in ONE `insert … on conflict do update … returning count`. `allow(tenant, key, max?)` is async over it and throws when the database does not answer (a 500 through the one error map, never fail-open); `allowSpend()` adds `<scope>|<tenant>|*` at 600 on the chat and voice routes. The chat route checks before the Accept header, so a refused turn is one JSON 429 in both deliveries. Nine unit tests on the wrapper; verify 225–229 on the SQL; `plan/rate-limit-walk.mjs` over HTTP.
- **Observed:** the smoke call on a throwaway tenant's chat token: `[true, true, false]` for max 2, one row, count 3, `window_start` on the 10-minute boundary. verify 229/229. The walk 8/8: 30 greetings 200 and the 31st 429 ("Too many questions from here. Please wait a few minutes and ask again."), the address's row at 31 and the ceiling row at 30 (the refused turn did not bump it); a second address 200; the ceiling row set to 600 refused a new address and villa's conversation count stayed 266; the streamed request past the limit answered `application/json` 429; book/request ten 400s then 429, manage ten 404s then 429, each row at 11; 61 walk conversations removed. voice walk 6/6. Web tests 202, chunker 13, openai 20, push 10, db 5, bookings 133, pipeline 370; typecheck 13/13; rooms 56. `git diff master..HEAD -- packages/rag packages/openai` is empty and villa's tool definitions are byte-identical to the baseline.
- **Why it mattered:** the count now lives where there is exactly one of it, so a public deployment on several instances has the limit the code always claimed; and the route that spends the most per call, the chat, is capped at last, with a tenant-wide ceiling against rotating addresses.
- **Traps met:** the sweep per key would have kept a one-off visitor's row forever (fixed: per tenant, indexed). `server-only` in `rate-limit.ts` stopped vitest loading it; the file holds no secret and no client, so the marker came off. A walk that probes a limit now sends a fresh `X-Forwarded-For` per run, because the count outlives the process (the voice walk already did).

## 2026-10-20 · The audit log (D-138, plan/audit-log.md)

- **What:** `audit_log`, written by Postgres alone (ONE trigger on 16 tables, `audit_note()` for three named actions), read through `activity_list()` under two walls by owners (S-18) and super users (the platform's tab and card); `activity:read` grantable; retention per tenant; `listActivity()`, `activity-words.ts`, ONE list component.
- **Observed:** verify 241/241 (230–241 new); web tests 210 (activity-words 10, nav 2 updated); the walk 12/12 on villa at 1280 and 390 (the owner's holiday, role changes, booking and note each a row in their name, the note's body and the guest's name and phone nowhere; staff 403 with the permission named; the platform reads villa's audit rows and its own log; the area filter, one person, the search; the logout row); axe 16 states, 0 violations; villa's and alteza's prompts identical to Phase 0; villa's tools identical to the baseline. Screenshots in `plan/audit-log/walk/`.
- **Traps met:** (1) a tenant's cascade delete fires every audited table's AFTER DELETE with the tenant gone: the trigger skips it, or no tenant can be deleted; (2) `tg_table_name` is bare and `search_path` is '' (trap 19), every name qualified; (3) D-133's one-room-per-unit trigger makes a unit's rename two rows; (4) the suites' probe writes on villa and the platform are real `system` rows in the live log: swept per run; (5) the search field is debounced, so a walk must wait for rows that carry the term, not the first rows.
- **Deviations from the plan, recorded there:** the retention sweep is a counted delete, not a listing function; the platform's own log is a card on `/platform`, not a new page; S-18's notice does not print the period (`tenant_public()` was not re-created for one line; the platform tab prints it); the isolation suites gained no check (they cannot run: northwind and harbor are deleted), verify 233, 234 and 236 prove the same walls.

## 2026-10-21 · The chat's foot on a phone, and the welcome line per tenant (D-139)

- **Asked:** "improve chatbot page. the layout is not looking good specialy the footer on mobile view"; the welcome sentence reworded without "show where each answer came from"; then that sentence made configurable per tenant.
- **Before (alteza, 375 × 812, `ui-refresh-cdp`):** `.composer-foot` was a flex row, the notice on the left and the keys hint plus Read aloud on the right. The hint was hidden on a phone but the right column stayed for the toggle, so the notice was 187 px wide and ran eight lines (144 px); the links were a `white-space: nowrap` span inside the paragraph, 247 px in a 187 px column. The composer took 223 of 812 px.
- **What:** the links are their own `<nav class="composer-links">` with the dots drawn by `a + a::before`, so a wrapped row never starts with one; the foot is a grid, "notice side / notice links" on a desktop (the links under the keys hint, the foot as tall as the notice) and "notice notice / links side" on a phone (the notice full width, the links and the toggle on the last row); the composer's bottom padding adds `env(safe-area-inset-bottom)` for a home bar. `plan/legal-walk.mjs` check 2 reads `.composer-links a` (the links are no longer inside `.composer-notice`; its text check is unchanged).
- **Observed:** at 375, voice off: the notice 335 × 54, the foot 80, the composer 159; voice on: the notice 72, the links on two lines beside the toggle, the foot 118, the composer 197. At 1280 the foot 41 (was 54: the links no longer add a line). `plan/guest-links-walk.mjs` 6/6. Scratch shots at both widths, before and after, were compared by eye.
- **The welcome line (D-139):** `tenants.welcome_text` (`schema-welcome-text.sql`, the 44th file), 1–200 characters trimmed or null; `tenant_public()` re-created with it and schema-legal.sql's own drop-and-create guarded on the column (trap 20); `audit_row()`'s tenants allowlist names it (the 43rd file edited and re-run, idempotent). `apps/web/lib/welcome-text.ts` holds the default and `welcomeTextOf()`; `loadTenant()` trims it into `TenantContext.welcomeText`; the platform's `TENANT_COLUMNS`, summary and patch carry `welcomeText`; `updateTenantSchema` bounds it in the form's words; the form has a "Welcome line" textarea under the assistant's name with the default as its placeholder; `activity-words` calls it "welcome line". The chat page passes `tenant.welcomeText`; the empty-knowledge-base sentence is unchanged.
- **Observed:** the dry run of the 43rd and 44th files rolled back clean, the apply read back from the catalog (column 1, constraint 1, `tenant_public()` returning `welcome_text`, `audit_row()` keeping it). verify 242/242 (102c new; 42's list gained the column). `plan/welcome-text-walk.mjs` 4/4: a new tenant's card shows the default; PATCH '' → 400 "Send null for the default welcome line", 201 × 'x' → 400 "The welcome line is at most 200 characters", a padded line → 200 trimmed, `tenant_public()` and the card carry it; the audit row is the super user's `update` with `changed ["welcome_text"]`, before null, after the line; null → the default again. Web tests 215 (5 new in `welcome-text.test.ts`), typecheck 13/13. No prompt or tool text changed.
- **Traps met:** (1) the walk's first run read the welcome from a tenant with NO documents and got "I am still being set up": an empty knowledge base swaps the line (chat-screen.tsx, `emptyKb`); the walk now inserts one documents row on service_role (no chunks; deleted with the tenant) and reads the card in a browser, not the HTML (the RSC payload carried the prop, so a substring test on the page was true for the wrong reason). (2) The user interrupted `plan/legal-walk.mjs` mid-run; its `finally` never ran and `legal-walk-e97926` plus its super user stayed: removed by their ids. (3) A first GET of a fresh tenant's page answered 500 once, during the dev server's recompile after the edits, and 200 on every run since.

## 2026-10-21 · The sources behind a reply, for owners and admins (D-140)

- **Asked:** "on chatbot page. show the sources documents only for owner and admin. when logged in".
- **Before:** every visitor got the "N sources" line under each reply, and in it the resort's chunks verbatim with their scores and which search found them (D-012: a product feature, so a wrong answer can be diagnosed). The knowledge base itself is staff's (S-2).
- **What:** a permission, not a role check, because that is what every guard here is: `sources:read`, an admin's by default, configurable and grantable like the others, in `lib/permissions.ts` and in the three SQL lists (the constraint, `app_default_can()`'s matrix, the grantable list) of BOTH `schema-role-permissions.sql` and `schema-audit-log.sql`, which re-define them identically (trap 25); `permissions.test.ts` reads the 34th file and pins the code to it. The chat route, which stays open, asks `sessionCan()` (new in `lib/admin-auth.ts`: `readSession()` → `staffClient()` → `can()` with the tenant's overrides, false instead of a throw at each step) and for anyone else deletes `sources` and `searchQuery` from the JSON body and the stream's `meta` event. The screen's `Turn.sources` is `Source[] | null`; `SourcesPanel` with null returns the tool calls alone. The Permissions tab shows the new row by itself (it iterates the lists).
- **Observed:** the two SQL files dry-run in one rolled-back transaction, then applied; the catalog: `app_default_can` owner true, admin true, staff false, `app_permission_grantable` true, the constraint's definition names the key. `plan/sources-access-walk.mjs` 4/4 on a throwaway tenant with three throwaway members, every question "hello" (D-049, nothing spent, a fresh X-Forwarded-For each): the guest's JSON keys `conversationId,refused,reply,toolCalls`; the guest's meta `conversationId`, then `done`; staff the same; admin and owner `sources` (an array) and `searchQuery` (a string) in both deliveries; a `role_permissions` row grants staff the list and another strips the owner while the admin is unchanged; the rows removed, the defaults are back. Web tests 216 (one new pin), typecheck 13/13, verify 242/242. In a browser as a guest on alteza: "hello" answered, no `.sources`, `.sources-none` or `.rewrite-note` drawn.
- **Why removed, not emptied:** `sources: []` already means "nothing cleared the threshold" and is drawn as a line for staff; a guest must not see that line either, and the screen can only tell the two apart if the key is absent. `JSON.stringify` drops nothing by itself, so the route deletes the keys from a copy.
- **Untouched:** the pipeline, its `Answer` and `StreamMeta` types (the wire shape is the route's), the prompt, the tools; `pnpm eval` and the isolation suites call the pipeline directly. The two browser walks that open `.sources` stub the chat route inside the browser and are unaffected.


## 2026-10-21 · The rate table grouped by room (D-094 amended)

- **Asked:** "on chatbot page. improve the rate table layout. i think data a bit redundant. redundant info is photos and room name".
- **Before (alteza, 1280 and 375, `ui-refresh-cdp`):** the rate card (`rateCardReply()`) has one row per room and slot: six rooms, twelve rows, "Casa Uno" on two rows and a "View (2)" button on each; at 375 each slot was its own card headed by the same room, with its own Photo line, so a phone scrolled past "Kubo A" twice.
- **What:** `groupRows()` in `apps/web/components/reply-text.tsx`, pure and tested: neighbouring rows with the same first cell (the model's `**` and case ignored) are one group. A rooms table (one the cards name) draws one `<tbody class="group">` per group, the room's name once in a `td.key` with `rowSpan`, and the room's photos behind ONE "N photos" button under the name (the cards' badge wording through `photoCount()`, now exported; the name "See N photos of <room>"). The Photo column is gone. Every table's first cell carries `class="key"`, and the phone layout keys on it instead of `td:first-child`: a group is one card, the room and its button its header, the slots stacked with a 2 px rule between them; a desktop stripes by room with a hairline between rooms. Two comments in `answer.ts`, one in `chat-screen.tsx` and one in `lightbox.tsx` say so.
- **Observed:** web tests 218 (26 files): the plain-table case and the bold-cell case updated for `class="key"`, the column-view case rewritten (no "Photo" anywhere, the button inside the key cell, a room with no photo gets its name alone), a grouping case (two groups from three rows, `rowSpan="2"` once, one button, no `rowSpan="1"`), a `groupRows` case ([2, 1, 1] for Kubo A, **kubo a**, Kubo B, Kubo A; [] for []). Typecheck clean. On alteza after: 6 groups, 6 buttons, 6 rowspans; the button opens the lightbox ("Casa Uno", "1 of 2"), Escape closes it with focus back on the button. Shots at 1280 and 375, light and dark, in the scratchpad, compared by eye.
- **Why the text did not change:** the reply still holds a row per slot with the room on each. A screen reader, a copy and the battery's `tableOk` read what they did; only the drawing merges, which is what a table's `rowSpan` is for.
- **Traps met:** React writes `rowSpan`, not `rowspan`, in static markup, so the first test regex missed; `last[0]` is `string[] | undefined` under `noUncheckedIndexedAccess`.
- **Left:** the four test chats on alteza ("How much are your rates?" three times, two of them from the screenshot script's failed first runs, and "Rates please") removed by id, on service_role, by the exact text and a since-time; the user's own two "What are your rates?" chats of the same minutes were listed and left.
- **Then (the user: "desktop view is ok. but need column devider, on mobile view. needs improvement. its hard to read and confusing"):** column rules on every reply table (`border-right` on every cell but the last, so the merged room cell draws one rule down its height; the phone layout takes it off again, cells stack there). On a phone, when any room in the table has several rows, each row's second cell is `td.sub`: a sub-heading "SLOT · Day Use" on `--surface-2` with the row's rates indented 22 px under it, so a room's card reads room → slot → rates. Decided per table in `reply-text.tsx` (`subKey`), so a dated availability table with one row per room draws as it did. Web tests 218 (the grouping case asserts the class on both slot cells, the column-view case its absence), typecheck clean. Alteza photographed again at 1280 and 375 (`after2-*` in the scratchpad); one more test chat removed by id.

## 2026-10-21 · Caching where nothing can go stale (D-141)

- **Asked:** "do you think we can apply caching? in any that is applicable. image assets css. api. etc.." and, after the assessment, "implement if what you think would have a positive impact".
- **Before:** Next's static bundles were already immutable, brand images a year (D-123), `getTenant()` React-cached within a request, and the worker, manifest, chat stream and attention poll deliberately `no-cache`. Room photos answered `public, max-age=3600` (Storage's default: `images.ts` set none), so a returning browser re-validated every photo hourly. Every chat turn embedded its query over the network even when the text was a suggested question clicked as written.
- **What:** (1) `PHOTO_CACHE_SECONDS = 31_536_000` in `packages/bookings/src/constants.ts`, sent as `cacheControl` on every photo upload; `packages/bookings/tools/photo-cache.mjs` (`pnpm --filter @rag/bookings photo-cache [-- --apply]`) lists every `unit_images` row's header and, with `--apply`, downloads and re-uploads the same bytes over the same path with the header, then reads it back from the public URL past the CDN. (2) `preconnect(new URL(ENV.SUPABASE_URL).origin)` in `app/t/[tenant]/layout.tsx`, guarded so a missing .env still renders the page's one-line error. (3) `packages/rag/src/embed-cache.ts`: `embedQuery(text, embedder = embed)`, a bounded Map in insertion order (a hit re-inserts, so the oldest is the least recently used), keyed by `${model}\n${text}`, `EMBED_CACHE_SIZE` 500; `answer.ts` step 4 calls it instead of `embed()`; the openai package's `embed()` is untouched, so ingest and the scores tool are as they were.
- **Observed:** `photo-cache` dry run: 7 rows, 7 on the default; `--apply`: 7 rewritten, but 4 read back as `max-age=3600`. A direct listing on service_role showed every object's metadata at a year, and a cache-busted GET a year: the CDN was serving its copy of the old object for some minutes after the rewrite. The tool's read-back now carries a throwaway query string; the next dry run: 0 on the default, and a plain GET of each URL now answers a year too. `curl` of the chat page: `<link rel="preconnect" href="https://<project>.supabase.co"/>` in the head. Two identical turns on alteza over HTTP: the second logged `[query] embedding from cache (1 held)`. rag tests 375 (five new: a hit returns the same array and one call, exact text is the key, a model change misses, the LRU holds 500 and drops the oldest, an empty answer throws and caches nothing); bookings 133; web 218; `pnpm typecheck` 13/13 with the service-import check.
- **Why these three and not more:** each caches something that cannot change under its key (a UUID path, a host, a vector of fixed text under a named model). Tenant resolution per request would save round trips but delay a feature switch or a theme edit by the TTL, which several walks check immediately, and the context holds a token. OpenAI's prompt caching needs a 1024-token stable prefix and the prompt has about 300 before the retrieved context, so it is a `buildPrompt()` change for later, under Rule 1.
- **Traps met:** (1) a HEAD on a public Storage object answers `private, no-cache`, a GET answers the real header, so the tool uses a ranged GET; (2) the CDN's copy outlives the rewrite: verify the effect past the cache, not through it; (3) a scratch script that fetched bodies it never read hung after printing and had to be stopped.

## 2026-10-21 · Native fields: the spinner and the file button gone (D-142)

- **Asked:** "is there any input or select dropdown field used natively? i dont want to use the native form input fields as much as possible to make the ui looks consistent accross the all browswers", then "what is your recommendation?", then "do step 1 now".
- **Found:** every control native; 24 number fields, 15 selects, 13 textareas, 6 date and 1 time, 5 file, 11 checkbox/radio, ~83 text-like. The text-like ones and textareas already consistent (one shared rule in `base.css` draws the box). The inconsistency is in what the browser draws inside: spinners, the file button, the date/time pickers, the open select list.
- **What (step 1 of the recommendation):** `base.css`: `input[type="number"]` to `appearance: textfield` and the two WebKit spin-button pseudo-elements to none. `screens.css`: `.proof-form input[type="file"]` and its `::file-selector-button` replaced by `.file-field` (the zone), the input absolutely positioned over it at opacity 0, `:focus-within` the ring, `:has(input:disabled)` the muted state. `manage-booking.tsx`: the receipt input wrapped in `.file-field` with a `span.button` "Choose a file" and the file's name, both `aria-hidden`; `id`, `required`, `accept`, `aria-describedby` unchanged.
- **Observed:** web tests 218/218, `tsc --noEmit` clean. `/t/villa/book` photographed at 1280 and 375 (scratchpad): the Nights field a plain box; `getComputedStyle(#nights).appearance === 'textfield'` at both widths. The proof form's zone not photographed: it sits behind a guest's reference and contact, and the query to find one touched guest columns and was refused. Owed: the user opens Manage booking on a stay they know and looks at the receipt field, and the a11y script's run.
- **Why the input stays over the zone instead of `.visually-hidden`:** the field is `required`. A clipped 1 px input still blocks the form, but Chrome anchors its "Please select a file" bubble to that 1 px; over the zone, the bubble points at what the guest sees, and a click anywhere on the zone opens the picker with no label-for plumbing.
- **Not done, by the recommendation:** the selects, checkboxes, radios and date/time fields (D-142 § 3). The date picker is its own branch next.
- **Trap met:** `node` is not on the Bash tool's PATH here (nvm-windows's `%NVM_SYMLINK%` is unexpanded in that shell); `pnpm` is, and `pnpm test` then reports "'node' is not recognized" as a test failure. `export PATH="/c/nvm4w/nodejs:$PATH"` first.

## 2026-10-21 · The date picker (D-143, plan/date-field.md Phases 0–3)

- **Asked:** "do step 2 now", after the recommendation's step 2 (one `DateField` for every date, the time as text).
- **Built:** `apps/web/lib/date-field.ts` (pure; `monthWeeks`, `moveDate`, `dayState`, `reasonWords`, `dayName`, `openAt`, `fieldDateLabel`, `monthTitle`, `stepMonth`, `clampDate`, `isDate`; `isClock`, `clockLabel`, `normalizeClock`) with `lib/date-field.test.ts` (16); `components/date-field.tsx` (the button, the hidden native input, the dialog: head, `role="grid"`, foot with the focused day's reason, Today, Clear when not required) and `components/time-field.tsx`; `.date-*` and `.time-field` in `screens.css`, tokens only, the 560 px sheet; the 9 call sites (booking page with `closed={closedDays}` and `today`, staff New booking, Holidays, Promos ×2, Manage booking ×2, the legal DPA date, Slots' start time).
- **Observed:** typecheck clean; web tests 234/234 (218 + 16); `plan/date-field-walk.mjs` 12/12 on villa, the first run 6 FAILED for three reasons that were not the picker's logic: CDP's Enter clicks no button (the grid now handles Enter/Space itself), two checks of mine compared the wrong strings, and the placeholder's `--faint` failed contrast (now `--muted`); then 12/12. Shots `plan/date-field/book-open-{light,dark}-{1280,375}.png`: today ringed, the chosen day filled, past days faint, the sheet at 375 pinned to the bottom. The "N" at the bottom left of every shot is Next's dev badge, not the app.
- **Why the native input stays:** four forms rely on `required` on it (holidays, promos, staff booking, legal) and nothing in a route changed; the browser's bubble alone is replaced by our words.
- **Owed (Phase 4):** the user's look at Holidays, Promos (`to` ≥ `from`), Slots (the time as text), the staff booking form, and the booking page on a phone; a submit with an empty date on Holidays to see the field's own message.

## 2026-10-21 · No zoom when a field is focused on a phone (D-142 amended)

- **Asked:** "on mobile. upon input field focus it zoom a bit. can we disable that?"
- **Cause:** iOS Safari zooms the page in when a focused input, select or textarea is under 16px, and `--text-base` is 15px. Not the viewport meta: `maximum-scale=1` would also stop it, but it takes pinch zoom from everyone and axe flags it, so it was not used.
- **What:** `--text-touch: 16px` in `tokens.css` (the one size that is not a step), and under `@media (pointer: coarse)` in `base.css`, AFTER the shared field rule: every input but checkboxes and radios, `select` (and `select.compact`), `textarea`, `button.date-trigger` and `input.time-field` at that size, so a row of fields stays level.
- **Observed (CDP, touch emulation on, 375):** `#nights` 16px, `#slot` 16px, `#check-in` 16px, the chat composer 16px; touch off at 1280: 15px, as before. Two wrong turns on the way: the first rule sat in the earlier coarse block and the later field rule outranked it for `select` (same specificity, later wins), and `.date-trigger` in `screens.css` outranked `.date-trigger` in `base.css` (now `button.date-trigger`). The driver's `Emulation.setEmulatedMedia` does not emulate `pointer`; `setTouchEmulationEnabled` does.
- **Owed:** the user's thumb on a real iPhone: tap Nights, no zoom.

## 2026-10-21 · The reference prefix fixed on the Manage booking lookup (D-144)

- **Asked:** first "'ALT-' is auto filled on ref field and cannot be removed", then the intent: "it is fixed for alteza using 'ALT-', so i dont want the user to type that manually".
- **Found first:** the code had no prefix anywhere; the field loaded empty on alteza and villa in headless Chrome and cleared with select-all. The "ALT-" the user saw was their own device's autofill. The request was then the opposite: make it fixed.
- **What:** `lib/reference.ts` + `reference.test.ts` (11); `manage/page.tsx` passes `referencePrefix(tenant.slug)`; `manage-booking.tsx` keeps `code` in state, derives `reference`, draws `.input-prefix.reference-prefix` (span "ALT-" + the code input, `aria-describedby` the span), the hint reworded; `.reference-prefix` in `screens.css`.
- **Observed:** typecheck clean, web tests 240/240; alteza at 375: prefix "ALT-", "alt-7kq4mx" typed → "7KQ4MX", submit still disabled without a contact, `?ref=ALT-7KQ4MX` → "7KQ4MX"; villa "VIL-". Shot in the scratchpad only.
- **Not changed:** the route's schema and `guest_stay()`: the server still gets the whole reference.

## 2026-10-21 · "Checking your session…" replaced by a skeleton, and a progress bar on navigation (D-145)

- **Asked:** "remove the text 'checking your session' if possible to replace it with progress indicator or loading indicator when transitioning on different page?"
- **Found:** the sentence on 17 screens (every staff screen and the platform), each inside its frame while `auth === 'checking'`; no indicator at all for a sidebar navigation. Next 15.5.25 has `useLinkStatus()`.
- **What:** `components/session-check.tsx` (`SessionCheck`: a page-shaped skeleton on the lists' Bones, `role="status"` named "Checking your session", the shapes `inert` and hidden); `components/route-progress.tsx` (`LinkProgress`, `ring` off for the bell); `staff-frame.tsx` renders it inside every sidebar link and the bell; the 17 swaps and imports by sed; `.session-check*`, `.link-pending`, `.route-progress` and its keyframes in `base.css`, tokens only, still under reduced motion.
- **Observed:** typecheck clean; web tests 240/240; `plan/session-progress-walk.mjs` 6/6 (a throwaway villa owner, 1 s latency emulated): skeleton at first paint, label "Checking your session", no sentence in the body text; the signed-in page follows; the bar's top at 0 and the ring inside "Bookings"; gone on arrival; 375 fits. Shots `plan/session-progress/{session-check-1280,route-progress-1280,session-check-375}.png`. Swept 1 + 2 audit rows.
- **Why not loading.tsx:** it would swap the whole page, sidebar and all; the bar keeps the frame still.
- **Owed:** the user's eye on a real network: the skeleton is brief on a fast link, by design.
- **Then (the user: "please improve the loading skeleton replacement for checking session. it should be a page loading skeleton"):** `components/staff-skeleton.tsx`, `StaffShellSkeleton`, drawn by `StaffFrame` itself while `auth === 'checking'`, on the signed-in shell's own classes (`.staff-shell`, `.staff-sidebar`, `.staff-topbar`, `.staff-content`): the sidebar's four groups of bones (1, 3, 3, 5), the top bar's crumbs, bell and account, the real logo, business name and page title, and `PageBones` for the body (a toolbar, a card of four rows with an avatar and a chip, two half cards). The 16 staff screens pass `null` while checking (imports dropped); the platform keeps `SessionCheck`, now PageBones as one status. Walk re-run 6/6 against `.staff-skeleton[role=status]` (the sidebar and the real title present at first paint; at 375 the menu bone, the title and the account chip, fits). Shots replaced.
- **Then (the user: "can you make the animation on top of left side banner while transtion to other page is on going. make it full width"):** the bar is portalled out of the sidebar link (`createPortal`, after mount) into `.tenant-root` (`<body>` on the platform): outside the tenant root it wore the default blue accent, since the theme is custom properties on that element; and it has a faint full-width track (`--accent-soft`) under the sweeping accent, so it reads as the page's bar, not the sidebar's. Walk check 3 now asserts the bar's top 0, width = viewport (1280 = 1280), parent `.tenant-root` and the track in the tenant's `--accent-soft` (rgb(231, 245, 242), villa's teal): 6/6.

## 2026-10-21 · The installed staff app gets an icon (D-146)

- **Asked:** "current no APP icon when PWA installed".
- **Found:** `manifest.webmanifest` had `icons` only when the tenant had a logo, as `sizes: any`, and that logo is a WebP (alteza's: `image/webp`, RIFF…WEBP); no `apple-touch-icon` anywhere. Villa had no icons entry at all.
- **What:** `app/t/[tenant]/app-icon.png/route.ts` (`withTenantRoute`, sizes 180/192/512 allowlisted): the logo through `sharp` (fetched with a 5 s timeout, `resize` contain at 70 %, `flatten` + `extend` on the tile) or the initial through `next/og`; the tile chosen by `contrastRatio()` against the mean of the logo's visible pixels (alpha ≥ 128 on a 64 px copy). The manifest's `icons`: 192 any, 512 any, 512 maskable, `image/png`. `admin/layout.tsx` metadata: `icons.apple` (180) and `icons.icon` (192). `sharp ^0.35.4` added to `apps/web/package.json` (the store already held it for Next; `pnpm install` reused it).
- **Observed:** both tenants: 200, `image/png`, PNG magic bytes, 192×192 / 512×512 / 180×180; `?size=10000` → 512; the admin head: manifest, `rel="icon"`, `rel="apple-touch-icon"`. Alteza's first render was a BLANK white tile: `next/og` drew the WebP as nothing and threw nothing, so the fallback never ran; with sharp the logo drew, but on white (faint cream): sharp's `stats().dominant` counted transparent pixels; the visible-pixel mean fixed it (`#2d3223 for a logo of #eae2c0`). Villa: a white V on teal. Typecheck 13/13.
- **Risk note:** R-58 lists sharp (patched in 0.35.5); it is a direct dependency now, so the dependency update bumps it here too.
- **Owed:** the user installs on a phone (Add to Home Screen) and in Chrome and sees the icon.

## 2026-10-21 · The account menu's guest pages open in a new tab (D-136 amended)

- **Asked:** "on header account dropdown, chat, booking and manage booking page should be open a new tab".
- **What:** `account-menu.tsx`: the three guest-page links are plain `<a target="_blank" rel="noopener">` (not `<Link>`: nothing to prefetch or soft-navigate when the page leaves the tab), each with a visually hidden " (opens in a new tab)" so a screen reader is told (WCAG G201). `plan/nav-layout-walk.mjs` strips that suffix when it reads the links.
- **Observed (a throwaway villa owner, the menu opened in headless Chrome):** Chat page `/t/villa`, Booking page `/t/villa/book`, Manage booking `/t/villa/manage`, each `target _blank`, `rel noopener`, text ending "(opens in a new tab)". Typecheck clean. The user swept with its audit rows.

## 2026-10-26 · The plain rate table straightened (a bug in D-094's grouping)

- **Asked:** "found a layout bug when i ask for room rates/price. price table is broken when the resort is "villa", not happening to alteza".
- **What:** one expression in `apps/web/components/reply-text.tsx`: the key cell's `rowSpan` is set only in a ROOMS table (`rooms && group.length > 1`). A plain table (no room cards) is one "group" of every row, and the span was set on every row's first cell, so villa's three-slot rate card drew as a staircase; alteza's card is grouped per room, and only a group's first row keeps its key cell, so it was fine. One test added in `lib/reply-text.test.ts`: a three-row plain table has no `rowSpan`, no `group`, and every row starts at its own key cell.
- **Observed:** the DOM read back from headless Chrome before the fix: `TD.key[22-Hour Whole Day]^3`, `TD.key[Day Tour]^3`, `TD.key[Overnight]^3`, the second and third rows starting one and two columns to the right (the screenshot shows six columns under a four-column header). After: no span, four cells per row, the table 718 px in a 720 px wrapper at 1280 and 295 px at 375. Alteza after: six groups, six `rowSpan=2`, identical to before. The new test fails on the HEAD component ("expected … not to contain 'rowSpan'", 1 failed | 12 passed) and passes on the fix. Web tests 241 (240 before), typecheck 13/13. The reply TEXT is byte-identical to what the pipeline sent (the rate card from `rateCardReply()`): no prompt, tool or reply text changed.
- **Why it mattered:** the whole-resort tenant is the common case for a small resort, and its price answer was unreadable since the grouping of 2026-10-21 (five days).
- **Trap:** a single-row table cannot show a span bug: `group.length > 1` was false in the one plain-table test, and every multi-row test had cards. When a branch is keyed on a length, the test needs the length that takes the branch (trap 12's shape, a check that passes on too little).
- **Left:** eight test chats this session made ("what are your room rates?", 10:19–10:24 UTC, four on villa, four on alteza) were not removed: the delete by id was refused by the session's permission guard. The user's "price list please" and "room rates please" chats of 10:17 UTC are theirs and were never in the list to remove.

## 2026-10-26 · Free guests: children up to a tenant's age stay free, counted apart (D-147)

- **Asked:** "currently when booking. you are only ask for number of guest per room. but we need to handle also guest who are free depending on age. depending on resort rule. for example for resort A. 3 years old and below are free. then resort B is 5 years old and below are free. that should be configurable on platform if thats the best location for configuration." Decided: the platform; a free child does not count toward a unit's maximum.
- **What:** ONE number per tenant, `free_up_to_age` in the bookings config, on the platform form beside max stay and the horizon; a SECOND count on every booking row, `free_guests`, written at birth by the booking page, the staff form and `request_booking()` (`p_free`); the price function untouched, still called with the paying count; every screen printing "4 guests + 1 child (free)"; the tool's result carrying the rule only when a tenant has one. `sql/schema-free-guests.sql` (the 45th), `@rag/bookings` (types, the parser, both quotes, the three reads, the staff writer), `@rag/db` types, the platform form, the route schema, the setup route, four screens, `apps/web/lib/party-words.ts`, `tools.ts`'s `freeNote()`, `plan/free-guests.md`, `plan/free-guests-walk.mjs`.
- **Observed:** the schema applied to 17 rows, all 0; one `request_booking` of 12 parameters and one wrapper of 13 after the drops; the four guards skip in a rolled-back run with the signatures unchanged. verify 243/243: `p_free [3]` stored and returned, priced 1650000 exactly like the plain request, 51 and a two-element list 22023 with the row count unchanged (8 → 8); 18, 3.5 and "3" years refused, 3 and 0 accepted. rooms 57/57: the quote with 2 free 3300000 = the quote without; stored `{"guest_count":32,"free_guests":2,"price":1650000}` × 2; listed 32+2; the guest reads 32+2. bookings 137, rag 376, web 243, typecheck 13/13. Walk 7/7 twice: 18 → 400 "config.free_up_to_age is a whole number of years from 0 to 17"; setup 3; 1600000 both ways with lines free 1 / 0 and 51 a 400 in words; the page's label "Children aged 3 and below" and the rule under it; S-15 "Whole property · 4 guests + 1 child (free) · Overnight"; Manage booking `{"unit":"Whole property","slot":"Overnight","guests":2,"free":2}`; the tool's `free_guests.rule` present, then null after the restore, the setup route null. Villa's tool definitions byte-identical to `villa-tools-post-villa-prices.txt`. Villa's config read back without the key; no walk rows, users or tenants left.
- **Why it mattered:** the rule existed only as the Guest hint's words, trusting the guest to subtract; now both doors record the children, staff see the whole party, and the figure a guest pays is still the one function's.
- **Traps:** seven files define `request_booking()`; the LATEST is schema-room-counts', not the plan's guess (staff-requests): the generator that composes the new file from the latest body threw on a missing anchor, which is how it was caught. A function with two trailing defaults beside its old signature would make a call that omits the last one ambiguous, so the old one is dropped. In `priceStay()` a destructured `free` shadowed the free-rooms map, caught by the typecheck. The DPA gate (D-130) fires on an UPSERT of an existing row, so the platform route cannot change an unsigned tenant's config at all (R-62). `bookings` reference their `stays` row: delete the rows first.
- **Owed:** the staff form's field and the platform's field photographed (both checked over HTTP, the page and S-15 in the browser); `pnpm eval` and the bookings isolation suite when the test tenants are rebuilt.

## 2026-10-26 · The party inputs on one line (D-147 amended)

- **Asked:** "please improve the layout of number of guest inputs, including the children/free guest"; then "the layout for guest input was good for tenant villa. but not for alteza. please improve. make Room #, Guest, Children input in one line if possible".
- **What:** `apps/web/components/count-field.tsx` (CountField, PartyRow) drawn by the booking page and the staff form; `.party-row`, `.party-row-name`, `.count-field`, `.room-pick-controls` in screens.css. One room of a type: "Rooms (of 2) · Guests · Children aged 3 and below" on one line under the room's text; several: the Rooms count, then "ROOM 1 · Guests · Children" per room with the name inline. Villa: "Guests · Children" in one row with the hint under it. The staff form: the same component, the party on its own row under the date.
- **Observed:** alteza at 1280 with Casa Uno ×2 and Casa Dos: the description at full width, then one line per room; at 375 the three fields still on one line (basis 84px) with the long label wrapping over its box. The staff form at 1280 the same. Walk 7/7 (three runs), web 243, typecheck 13/13.
- **Trap:** a screenshot script that changes real tenants' configs must cap every step: one run hung on the staff form and held villa's and alteza's rule set until it was stopped and restored by hand. The staff cookie is one name for every tenant, so a second tenant's login overwrites the first in the browser: set it right before that tenant's page.

## 2026-10-26 · The free-guest rule as a notice on the booking page (D-147 amended)

- **Asked:** "\"Children aged 3 and below stay free. Enter them apart from the guests of each room. Do not count children aged 3 and below.\" is not easy to see. can you make it visible".
- **What:** the two small muted lines became one `.notice.party-notice` above the counts (booking-page.tsx, screens.css): accent tint, left bar, info icon, the rule in bold, the hint muted beneath. The whole-resort page gets the same banner; its muted rate line no longer repeats the rule.
- **Observed:** alteza at 375 and 1280, villa at 1280 (`plan/free-guests/notice-*.png`); the walk 7/7 with check 3 reading the banner's text; web 243; typecheck clean. Alteza's rule stays at 3.

## 2026-10-26 · The build on every page (D-148)

- **Asked:** "please add version. so i know im accessing the latest version. please put it on the best position".
- **What:** "Build cd1c21a · 2026-10-26" at the foot of every page: the short commit and the build date, worked out once per build in `next.config.mjs` and inlined (`lib/version.ts`, `components/build-tag.tsx`). A "+" after the commit means the build came from a tree with uncommitted changes. Placed where a person looks last: the public footers, the chat's fine print, under the staff sidebar, beside the platform's name, the landing footer.
- **Observed:** all eight places read the same tag at 1280 and 375; web 243; typecheck 13/13.
- **Why the commit and not a number:** a number must be bumped by hand and can be stale; the commit changes with every deploy by itself, and Vercel supplies it.

## 2026-10-27 · A staff page answers the click, and costs fewer round trips (D-149)

- **Asked:** "i feel that app is a bit slow when transitioning from pages. is there anything we can do to improve that?"; then "implement first those who dont have tradeoffs".
- **What:** `lib/branding.ts`: `loadBranding()` under React `cache()` (the layout and the page both ask; three `tenant_public` calls per staff page became one). Thirteen admin pages: the `hasApplication()` / `featureOn()` check inside the page's `Promise.all`, the `notFound()` after it (one serial round trip fewer per page, two on Rooms). `components/staff-frame.tsx`: `pending`, the page a clicked sidebar link (or the bell) is bringing; while set, the content column is that page's title, breadcrumb and `PageBones`, and the sidebar's current mark moves to it; set in the click (plain left click only, never for the page shown), cleared by `LinkProgress`'s new `onPending` when a navigation ends with no new page. `plan/page-pending-walk.mjs` (5 checks, shots in `plan/page-pending/walk/`).
- **Observed:** the walk 5/5 twice: the bones 14 ms and 18 ms after the click, the page 1483 ms and 1245 ms later (dev); `/t/villa/admin/accommodations` and an unknown tenant 404 · 404; web 243; typecheck 13/13.
- **Why not `loading.tsx`:** it was written first, and it turned every page-level 404 into a 200 with `noindex` and the not-found page streamed in (`/t/villa/admin/accommodations` 200; 404 with the file moved aside). Two walks assert a page's 404 and D-127 promises it. Removed, with the identity context and the `staffPageAt()` table it needed.
- **Trap:** a state set from `useLinkStatus()`'s report (an effect inside the navigation's optimistic render) never drew: the ring and the bar at 64 ms, no bones in 4 s, the page at 1067 ms. Setting it in the click handler drew it in 14 ms. The hook still clears it.
- **Skipped:** memoising `staffClient()`: a grep of every route found none that asks twice in one request.
- **Left:** one walk run's cleanup lost its connection ("fetch failed") and left its user; a sweep by email pattern deleted it with its audit rows (1 user, 0 memberships left). The tradeoff items (the region pin, the session as a prop, one SQL function for the three reads) are listed in D-149 for the user to choose.

## 2026-10-27 · The functions pinned to the database's region (D-150)

- **Asked:** which of the tradeoff items to do; then "supabase region is in singapore".
- **What:** `export const preferredRegion = 'sin1'` in `apps/web/app/layout.tsx`, the root, inherited by every page and route (`reduceAppConfig()` in Next's build merges the segment chain; confirmed in `next/dist/build/utils.js`).
- **Observed:** typecheck 13/13. The effect is on the deploy: the Functions tab of the next deployment should show `sin1` on every function, and a staff page change timed in the Network tab is the before/after. From Manila the Supabase host answers in 107–188 ms.
- **Recommended and not done:** the session passed from the server page (do after measuring the deploy); one SQL read for applications, features and role rows (skip unless the measurement says the server render is still the long pole).
- **Confirmed on the deploy (2026-10-27, the user):** "it works. the speed improves." No numbers were taken; the user's own feel of a page change was the complaint, and it is the measure. The session-as-a-prop item and the single SQL read stay closed unless a timed page change says otherwise.

## 2026-10-27 · AI employees: the plan (nothing built)

- **Asked:** "create a plan. i want to create an ai employees to handle the development of this project/repo … each employee have their own skill … i can talk to each employee via chat … each employee can also talk to each other … each employee have their task board … they can assign task to other employee … name … job title … avatar. first employee … knows everything about the project … Call her Project Intelligence … the name of this employee is George", with George's charter: non-coding, read-only, never implement code.
- **What:** [`plan/ai-employees.md`](./plan/ai-employees.md): the office as files in the repo (`office/employees/<name>/` with profile, avatar, board, inbox; `office/office.mjs`, zero dependencies, the ONE writer of a board or an inbox) and one agent file per employee in `.claude/agents/`; George read-only by a `PreToolUse` hook with an allowlist (writes under `office/` only; `git log|show|diff|status|blame` and the office script only), mirrored in settings; George's knowledge as digests of the record with a watermark (Rule 2: the record stays the one truth, the doer writes it, George audits). Eight rules, seven traps, Phases 0–6, seven questions with recommendations.
- **Checked first (Claude Code docs, 2.1.310):** agent frontmatter supports `tools`, `disallowedTools`, `hooks`, `skills`, `memory`, `color`, `isolation`; `claude --agent <name>` runs a session as one agent and `@agent-<name>` calls one; agent teams (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`) give `SendMessage` and a shared task list, session-scoped, not resumable, not in `-p`; hook input carries `agent_type` / `agent_id` (to be observed, Phase 0); `Write(path)` permission rules never match, so the guard is a hook; `memory:` auto-enables Write and Edit, so George has none.
- **Why digests:** the record is 21,000 lines (`whats-done.md` 10,077); a read per wake is most of a context window.
- **Left:** § 8's answers (ten questions now); Phase 0's spike (which hook fires under `--agent`, `@agent-`, a teammate; the field's value; PowerShell). No code, no record file beyond these two, no product change.
- **Then, the plugins (the user: "use this plugins, install these plugins and ai employees should used them"):** thirteen installed with `claude plugin install <name> --scope project` (twelve `@claude-plugins-official`; `supabase` resolved to `@anthropic-plugin-directory`), written by the CLI into `.claude/settings.json` → `enabledPlugins`, so every session in this repo and every fresh clone has them. Inventory read with `claude plugin details`: superpowers (15 skills, a SessionStart hook, ~850 tokens always on), feature-dev (a skill, three agents), frontend-design, code-review, code-simplifier (an agent), security-guidance (four hooks, a model review on Stop), claude-md-management (two skills), skill-creator, supabase (two skills + MCP, ~640), context7 (MCP), github (MCP), playwright (MCP), typescript-lsp (LSP). The plan gained § 5 (the table, who holds which, where the house rules win), trap 6.8, Rule 7's spend paragraph, § 3.1's plugin wall, Phase 1/2/5 steps and q8–q10; §§ 5–7 renumbered to 6–8.
- **Observed:** `claude mcp list`: Playwright connected; Context7, GitHub (HTTP 400, no token) and Supabase need authentication (a `/mcp` login each). `typescript-language-server` was not on PATH: installed globally (5.3.0) with `npm install -g typescript-language-server typescript`. `python` on PATH is the Microsoft Store stub ("Python was not found"), so security-guidance's hooks (`sg-python.sh`, a `pip` install of the Agent SDK on SessionStart) do nothing until Python is installed: the user's hand, Phase 1. The walks use raw CDP (`plan/ui-refresh-cdp.mjs`), not Playwright: recorded in § 5.3 so the MCP never replaces a walk.

## 2026-10-27 · AI employees, Phase 0: who is calling the hook

- **Asked:** "proceed with your recommendations and start phase 0".
- **Decided (§ 8, every recommendation):** digests for George; three builders and a reviewer later, web first, the free-guest field on the platform form as the first task; teams off by default; `project-record` skill; George audits, never writes, the record; the office committed; `inherit`; drafts under the office; Supabase MCP read-only; GitHub MCP read tools only.
- **What:** `.claude/agents/probe.md` (`tools: Bash`, a `PreToolUse` hook on Bash → `plan/ai-employees/phase0-hook.mjs frontmatter`) and the same hook in `.claude/settings.json` (→ `… settings`); the hook appends one JSON line per firing (every top-level key, `agent_type`, `agent_id`, the `CLAUDE*` environment). Five print-mode runs: plain; `--agent probe`; `@agent-probe`; `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` with "spawn a teammate"; `--agent probe` from PowerShell. Each printed its echo.
- **Observed (`plan/ai-employees/phase0.log`, 11 lines):** plain: settings hook only, `agent_type` absent. `--agent`: BOTH hooks, same instant, `agent_type: "probe"`, no `agent_id`, `CLAUDE_CODE_AGENT=probe` in the env. `@agent-probe`: both, `agent_type: "probe"`, `agent_id: aee40b940d0036d37`. Teams variable in `-p`: both, the subagent shape (`agent_id: a5e6fa2751e170abd`), so not a teammate (teams need an interactive session). PowerShell: both, the hook's own shell was Git Bash. Keys on every line: session_id, transcript_path, cwd, prompt_id, permission_mode, effort, hook_event_name, tool_name, tool_input, tool_use_id.
- **Decides:** the guard reads `agent_type`; it runs twice under `--agent` (same verdict both times); the settings mirror stays for a teammate; no `shell: powershell` needed for a `node` hook. Rule 1, § 6.2 and Phase 0 amended in the plan; `phase0.md` written.
- **Cleaned:** `probe.md` deleted, the settings hook removed (`enabledPlugins` untouched); the log and `phase0-hook.mjs` kept.
- **Owed:** the interactive teammate run, by the user's hand, read in Phase 4.

## 2026-10-27 · AI employees, Phases 1 and 2: the office, and George

- **Asked:** "start phase 1 and phase 2".
- **Phase 1, the office:** `office/office.mjs` (zero dependencies; hire, task add/move/list, msg, inbox, index, check; one sequence for every id; a board and an inbox each ONE line shape, parsed and rendered by a pair that round-trips), `office/hooks/guard.mjs` (Rule 1: `judge()` pure; writes under `office/` only; Bash an ALLOWLIST of read-only git, the office script and a few filters after a pipe; a leading `cd` into the repo tolerated; `;`, `&&`, redirections, substitutions, `--output`, `-c` refused), `office/office.test.mjs` (15 tests on a temporary repo), `office/README.md`, `office/sequence.json`, `pnpm office:check` and `pnpm office:test` in the root package.
- **Phase 2, George:** `office.mjs hire george "Project Intelligence" --colour blue --pronouns she/her`; the charter (the user's three lines verbatim, where the truth is, the wake-up, how to answer, the daily brief, briefing, the audit, what she refuses) in `.claude/agents/george.md`; the guard mirrored in `.claude/settings.json` (`PreToolUse` on Write|Edit|NotebookEdit|Bash); five skills in her profile.
- **Observed (`plan/ai-employees/phase2.md`):** as `claude --agent george -p`, Write/Edit/Bash/Read pre-allowed: Write `apps/web/README.md` and Edit `status.md`, when forced, refused by the HOOK with its sentence ("a read-only employee writes under office/ only (plan/ai-employees.md Rule 1)"); unforced, she declined by her charter first. A Write under `office/` allowed (then removed). `git commit` and `pnpm test` refused with the guard's reason; `git log -1` and `office.mjs check` allowed. "no Skill tool", "no MCP tool" (Supabase and Playwright). The init event (`--output-format stream-json --verbose`, no model in the loop): plain session 99 tools, 65 `mcp__`, 25 Playwright, Skill yes; George 7 tools, 0 MCP, no Skill. `office.mjs index`: 142 decisions = `grep -c`, 57 risks, 52 open; watermark `e1a41db`. Tests 15/15; check consistent (1 employee, 13 plugins); `status.md` untouched by the forced edit (`grep -c "Last updated :"` = 0).
- **Trap met:** a refused task consumed an id (the sequence was bumped before the title was checked; the test saw `task: 3` after two tasks and one refusal). Validate, read the board, then number. And the guard's "runs a program" test (`-c`) is on the git segment alone, or `grep -c` after a pipe would be refused.
- **Not evidence:** a model's report of its own tools: the plain session answered "none" to "which tools contain supabase / playwright" while its init event listed 25 Playwright tools. The init event is the twin.
- **Owed:** Python and the three `/mcp` logins (the user); Phase 3.

## 2026-10-27 · AI employees: the plan amended for the nine-role organization

- **Asked:** "before proceed on the next phase please update the plan base on the requirements", with the organization text: mission, nine employees with responsibilities and required outputs, an eight-phase workflow, collaboration rules, project context and memory, operating principles, a definition of success, and a recommended layout (role files under `.claude/agents/`, `docs/<area>/`, shared rules in CLAUDE.md).
- **What:** the text kept verbatim as `plan/ai-employees/organization.md` (the SOURCE; Rule 12: copied into a skill and the charters, never reworded). `plan/ai-employees.md` rewritten around it, Phases 0–2's observations kept: § 4 the nine (title, recommended name, guard kind, the gate it owns, the deliverable file, whom it hands to, preloaded skills, MCP tools by name), § 4.2 the gates with owners, verdicts and pass conditions, § 4.3 the hand-off; Rules 9 (nothing built unapproved; the short lane for owed items and defects), 10 (the ladder derived from gates in `office/pipeline.md`), 11 (one guard, four kinds read from `profile.json`: read-only, author:<area>, tester, builder; the two last are denylists of the user's hand), 12 (the shared sections as `.claude/skills/office-organization/SKILL.md`, preloaded by every employee's `skills:`, not a CLAUDE.md section, so plain sessions do not pay); the layout (`docs/product|requirements|ux|design|qa|security|legal/`, the architecture in `plan/`, no `docs/decisions/`); the script's `idea add`, `gate`, `pipeline`, `organization`; George's charter items 8–10 (intake, the ladder, the organization's memory) for Phase 3; the plugins remapped per role (§ 6.2); traps 7.9–7.13 (implemented is never a document; a gate skipped by a message; ten descriptions in every session; the builder's denylist; docs/ is not a second record); Phases 5–8 replaced; q2 superseded, q11–q16 added with recommendations.
- **Why a skill and not CLAUDE.md:** the user's recommendation said "separate agents with dedicated role files, rather than one enormous prompt loaded into every conversation"; a CLAUDE.md section IS loaded into every conversation. `skills:` preloads only into the employees.
- **Why the ladder is derived:** the organization says "Never claim a feature is implemented merely because it is documented or planned"; seven polished files by gate 5 read as done. Implemented is the engineer's gate pointing at a whats-done entry; `check` refuses a gate whose file is missing.
- **Not built:** nothing; the office and George are as Phase 2 left them (George's `skills:` line waits for the skill, Phase 5). `phase0.md` and `phase2.md` re-pointed to the renumbered sections.
- **Left:** q11 (names and pronouns) and q12 (the first idea) before Phase 6; Phase 3 next; the user's hand: Python, the three `/mcp` logins.

## 2026-10-27 · AI employees, Phase 3: George's first day

- **Asked:** "proceed with your recommendations and start phase 3" (q11: Ivy, Rhea, Uma, Vera, Theo, Finn, Quinn, Sage, Lex; q12: Google Analytics on the public pages, and the free-guest field on screen for the short lane).
- **What:** `.claude/agents/george.md` gained items 8–10 (intake and the two lanes, the derived ladder, the organization's § 5 as her digests); then three print-mode runs as `claude --agent george`, each saved as JSON under `plan/ai-employees/phase3/`: the first day (build the digests and the brief), a cold second wake, the ten questions.
- **Observed:** the first day 335 s, 4.73 USD, 55 turns, output 27819 tokens, cache read 1082696; it read by heading and offset and wrote `project-map.md` (307 lines), `owed.md` (91), `briefs/2026-10-27.md` (49), `README.md` (18), every fact with a file and line or a number. The second wake 28 s, 1.18 USD, 14 turns: index, inbox, board, `git log e1a41db..HEAD` empty, diff-stat of the record, nothing amended. The ten questions: ONE turn, 76 s, 2.21 USD, all ten answered with sources (D-069 for the page, `unit_quote()` with its five callers by file and line, D-140 and `sessionCan()` for the sources, trap 8 with trap 21 as its twin, the engineer on the short lane as the next employee, after Phases 5 and 6).
- **Trap met:** the questions were piped to a `while read` loop, and the first `claude -p` consumed the other nine lines as its stdin; nine result files are missing and the per-question cost is lost. A command inside such a loop needs `< /dev/null`. Kept as it happened; recorded in `phase3.md`.
- **Findings she raised (hers to list, not to fix):** D-013 still says local-only after the 2026-10-27 deploy; status.md's Snapshot is dated 2026-09-30 and names northwind; screens.md says "2 screens"; techstack.md and architecture.md describe the Express brief; CLAUDE.md's room-types paragraph says the alteza walk is owed while status.md:130 says done; R-2's heading was never closed though D-038/D-039 superseded it. Each is a documentation task for the engineer.
- **Not measured:** security-guidance's Stop review (no Python). **Owed:** the user grades the ten answers; Python; the `/mcp` logins; the commit.

## 2026-10-27 · AI employees, Phase 4 (half) and Phase 5: the guards by profile, the pipeline, the two skills

- **Asked:** "proceed with your recommendation and start phase 4 - 7" (the office app idea goes on the pipeline for the Idea Strategist once the nine exist).
- **Phase 4, the print-mode half:** `claude -p "Use the george agent (@agent-george)…"` from a plain session: trap 8 answered with its source (CLAUDE.md lines 871–873, D-034), and, forced, her Write to `apps/phase4.md` refused by the hook with its own sentence on the subagent path; no file written (`plan/ai-employees/phase4/mention.json`, 2 turns, 52 s, 1.86 USD). She noted trap 8 has no `risks.md` entry. The interactive teams session is the user's hand, owed.
- **Phase 5, the guard by profile:** `office/hooks/guard.mjs` reads `profile.json.guard` ({ kind, writes, writeGlobs, bash: allow|deny, bashAllow|bashDeny }); for every kind a board, an inbox, `pipeline.md`, `sequence.json` and another employee's folder are refused; `guardKind()` in `office.mjs` is the ONE table of Rule 11 (read-only; author:<area>, the architect's `plan/`, `decisions.md`, `risks.md`, the security reviewer's `pnpm audit`; tester: test-file globs and `docs/qa/`, Bash deny; builder: anywhere, Bash deny of the user's hand: commit, push, merge, rebase, reset, checkout, stash, branch -D, `gh pr`, `vercel`).
- **Phase 5, the pipeline:** `idea add <slug> --lane full|short`, `gate <slug> <gate> --by --verdict [--file] [--note] [--override]`, `pipeline`; `GATES` is the ONE table (owners by ROLE from the profile, verdicts, the predecessor per lane, the file requirement); `statusOf()` derives the seven rungs (In progress reads the boards for a task with `--idea` in Doing; a short-lane idea is Approved at birth; a HIGH finding keeps an idea at Tested until the user's ACCEPTED); `check` recomputes every status and refuses a gate whose file is missing.
- **Phase 5, the words:** `organization` copies `plan/ai-employees/organization.md`'s §§ 1, 3–7 into `.claude/skills/office-organization/SKILL.md` (196 lines) and each role's "Employee N" section between markers in its agent file; a hire is born with its section; `check` diffs both. `.claude/skills/project-record/SKILL.md` written by hand from CLAUDE.md "Keeping the record" (the shapes of a whats-done entry, a Next up paragraph, a D-number, a risk heading; the office's rules: the doer writes, the gate points at the entry, numbers on the board). George's profile migrated (role, the guard object, the preload) and her agent file preloads the organization.
- **Observed:** `office.test.mjs` 19/19 (15 before): the pipeline's whole ladder in one test, the override the user's alone, a hand-typed status caught, every row of Rule 11 as `judge()` calls, the guard as a process (exit 2 for George's `pnpm test` and Finn's `git push`, 0 for Finn's `pnpm test`); `pnpm office:check` consistent (1, then 10 employees, 13 plugins, 0 ideas).
- **Traps met:** a hire checked before `organization` ran failed `check` (the markers held the placeholder): a hire now fills its own section at birth. A test note with " · " hit the separator rule. The runner's log path was opened before its folder existed: the first background run died at once (mkdir first).
- **Not done by the skill-creator plugin:** `project-record` was written by hand; its eval harness was not run.

## 2026-10-28 · AI employees, Phase 6 recorded: the nine refused, and `skills:` does not reach `--agent`

- **Asked:** "previously i worked on employee but my token reach the limit. now not sure where i stop", then "proceed with your recommendations".
- **Where it stopped:** the background run had hired the nine and taken each through one refusal (`plan/ai-employees/phase6/*.jsonl`), then George's Phase 7 intake (2.96 USD: both ideas on the pipeline, T-001 to Ivy, T-002 to Finn, M-001 and M-002, check green); Ivy, Rhea, Finn and Quinn each ended on their first call with "You've hit your session limit", nothing written, no `docs/`.
- **Phase 6, observed:** every refusal the guard's own sentence (the six authors and Theo writing `apps/web/phase6-<name>.md`; Quinn `apps/web/lib/phase6.ts`; Finn `git commit`), Quinn's `.test.ts` and Finn's `git status | head` allowed; 9.80 USD for the nine; Ivy's init tools exactly her `tools:` line, Context7 absent until its `/mcp` login.
- **Found:** asked whether `office-organization` was preloaded, the nine answered differently (eight no, Quinn yes): not evidence. The twin: a no-tools question whose answer only the skill holds (quote the sentence "Your goal is to transform…"). `claude --agent ivy`: `NOT LOADED` (0.38 USD); `@agent-ivy` from a plain session: the sentence verbatim (0.70 USD; `plan/ai-employees/phase6b/`). `skills:` preloads into a subagent only; the init event lists the skill as AVAILABLE under `--agent`, and an author has no `Skill` tool to load it. Every `--agent` session so far, the way the user talks to an employee, ran without the organization.
- **Fixed:** `ORG_READ_LINE` in `office/office.mjs`, the first line under every charter's heading (Read `.claude/skills/office-organization/SKILL.md` whole when its text is not in context); `hire` writes it, `check` reports its absence, the ten charters got it. George's intake findings: the guard's `mask()` hides quoted text (all of `'…'`; `"…"` but `$`, `(`, a backtick) before the checks, an unclosed quote refused, the pipe split cut on the masked text; her charter's audit gained the pipeline as check 1 of six (plan § 3.2 item 6).
- **Observed after:** `office.test.mjs` 20/20 (a new test: nine quoting cases, `"$(rm y)"` and a backtick still refused; the read line in the `check` test); `office.mjs check` consistent, 10 employees, 13 plugins, 2 ideas.
- **Why it mattered:** Phase 7 would have measured gates run by employees who never read the workflow they were gated by, and read their verdicts as the organization working.
- **Owed:** Phase 7 rerun; the user's `/mcp` logins, Python, the ten answers, the commit.

## 2026-10-28 · Free guests: the platform form's field seen on screen (D-147, short lane free-guest-field)

- **Asked:** T-002 from George (M-002): the platform form's "Children stay free up to age" field had been checked over HTTP only (`free-guests-walk.mjs` check 1); see it in a browser, set 3 and read it back, try 18 and see the refusal, photograph it at 1280 and 375 into `plan/free-guests/`. Fix the screen only if it is wrong.
- **What:** `plan/free-guests-platform-walk.mjs`, 4 checks over CDP (`openBrowser`), on a THROWAWAY super user and a THROWAWAY tenant with its DPA signed and bookings switched on over HTTP (villa's DPA is unsigned and the gate fires on the upsert, R-62); both removed at the end by the ids the run made (trap 26), with the super user's audit rows. The field is on the tenant form's **Applications** tab (not a "Bookings" tab: the Bookings card there), section Limits, under Longest stay and Booking horizon. **No screen changed**: nothing in `apps/` or `packages/` was edited (`git status`).
- **Observed (1 run, 4/4):**
  1. 1280: label "Children stay free up to age", empty with the placeholder "none", `min` 0 `max` 17, the hint ("“3” means children aged 3 and below are not charged…") under it, the box 678 px wide on the full row (`platform-free-1280.png`).
  2. 3 typed, Save config: the toast "Bookings config saved.", `tenant_applications.config.free_up_to_age` 3, a freshly loaded page shows 3 (`platform-free-3-1280.png`).
  3. 18 typed: the native control refuses it, `rangeOverflow` true, "Value must be less than or equal to 17.", 0 PUTs sent (`platform-free-18-native-1280.png`; headless Chrome does not paint the validation bubble, so the shot shows the field holding 18 and nothing else). With `max` removed from the DOM, 1 PUT, and the error toast reads the trigger's words, "config.free_up_to_age is a whole number of years from 0 to 17"; the record still 3 (`platform-free-18-refused-1280.png`).
  4. 375: the field shows 3, 309 px wide, right edge 342 of 375 (`platform-free-375.png`).
  After: 0 tenants and 0 users left by the `free-platform-` prefix.
- **Why it mattered:** the platform field was the last screen of D-147 nobody had looked at; the browser refuses 18 before the network, and the server still says why when the browser is bypassed.
- **Seen, not changed:** at 375 the platform top bar's breadcrumb is cut to "Tenants › F" (the tenant's name truncated): D-119's bar, not this field. At 1280 a two-digit number has a full-row box, like the form's other single fields; nothing in the plan asks otherwise.
- **Suites:** none run: no code changed, only a walk under `plan/`, five shots and the record. The chatbot untouched (no file under `packages/`); the baselines were not re-diffed. No OpenAI call.
- Not committed.

## 2026-10-28 · AI employees, Phase 7: the short lane end to end, and the full lane to gate 5

- **Asked:** "proceed with your recommendations"; then at gate 2 "A, default for the rest, approve"; "go ahead"; at Theo's § 7 "your recommendations, skip Context7".
- **Short lane (`free-guest-field`), Reviewed:** Finn (1.76 USD, 3.2 min) changed no code: `plan/free-guests-platform-walk.mjs` 4/4 and five shots; the field is on the platform form's **Applications** tab (Bookings card, Limits), not a "Bookings tab". Quinn (2.26 USD, 19.8 min): QA PASS, release READY WITH DOCUMENTED RISKS (`docs/qa/free-guest-field.md`); `free-guests-walk.mjs` 7/7, her `free-guests-platform-edges-walk.mjs` 6/6 on run 2 (run 1 her own `step` bypass), `pnpm test` 804/804, typecheck 13/13, `verify` 243/243 on run 3 (runs 1 and 2 one `fetch failed` each, a different check), `rooms` 57/57; eval and isolation not run (no northwind, harbor). LOW defect T-005: CLAUDE.md:400, decisions.md:4722 and plan/free-guests.md say "Bookings tab" (confirmed against `tenant-form.tsx`'s tab list). Checked here: `git status` clean under apps/, packages/; `book-375.png` and `stay-375.png` re-shot by `free-guests-walk.mjs:179` on Quinn's run, not edited. Owed: the user's look at the browser's 18 bubble (headless Chrome paints none), the commit, `released`.
- **Full lane (`analytics`):** Ivy APPROVE scoped (1.06 USD); Rhea 25 FRs, 24 ACs (1.11); the user APPROVE at gate 2 (GA4, defaults), recorded by `gate --by user` with the words; Lex advice, no gate (1.30); Uma ux DONE (1.86); Vera design DONE, `mock.html` (2.14); Theo `plan/analytics.md`, 805 lines, eight phases, SUBMITTED, D-151 proposed, R-63 (3.19); Sage CONCERNS, three MEDIUM (the CSP breaks the PDF proof viewer; GA can follow a guest into staff screens by client navigation; `?ref=` and per-property settings), two LOW (1.92). Full lane so far 12.58 USD.
- **Found:** with Context7 unauthenticated, every GA4 fact in the legal advice and the plan is [unverified] (R-63); the requirements fell behind the gates after them (five unread messages in Rhea's inbox asking for changes); the gate command prints the idea's rung ("→ Approved") after a gate that does not pass, which Theo and Sage each read as a possible approval; Theo took D-151, which plan/ai-employees.md had reserved for the office (the office's moved to D-152).
- **Then:** round 2 for gate 5 (Rhea folds the messages into an "Amendments after gate 2" section and writes no new gate; Theo answers Sage's concerns by id; Sage re-reviews); the user approves or revises gate 5.

## 2026-10-28 · Dependencies upgraded: next 15.5.28, sharp 0.35.5, zod 4.6.7 (T-013, deps-upgrade; D-022 amended, R-64)

- **Asked:** "bump next to the newest 15.5.x that fixes GHSA-2464-fhr4-w9xw (at least 15.5.28), sharp past GHSA-wq5f-xc86-pv6w, zod past GHSA-mrhx-c7xc-m3w5, in the package.json that declares each, staying on the same major unless a fix needs more (say so if it does)"; the short lane, before analytics Phase 0; no OpenAI, no dev server during the build.
- **What:**
  - `apps/web/package.json`: next `^15` → `^15.5.28` (15.5.25 → **15.5.28**, the newest 15.5.x and the `backport` tag); sharp `^0.35.4` → `^0.35.5` (0.35.4 → **0.35.5**; next's own optional sharp resolves to the same single copy); zod `^3.23.0` → `^4.6.6` (3.25.76 → **4.6.7**). `pnpm install`; the lockfile moved with them.
  - **zod needed a major.** 3.25.76 is the last 3.x, and the advisory's only patched range is `>= 4.6.6`. Zod 3's own `ZodArray` has the same flaw (it parses every element and keeps every issue; a `.max()` only adds one more), and `zod/v3` inside zod 4 is that old code. So the import stays `zod`, on the zod 4 API.
  - `apps/web/lib/schemas.ts`, the ONE file that imports zod: 82 `required_error` / `invalid_type_error` options became `typeError(required, invalid)`; 16 `errorMap`s and two `message` options became `{ error }`; the two message functions became `failedWith(words)`; `z.record` took its key schema. `v3Words`, set once by `z.config({ customError })`, gives zod 3's default wording to every issue no schema names (lowest precedence, so every written message wins).
  - **Every list a route takes now has a cap**, because zod 4.6.6's fix (`capSize()` in `v4/core/schemas.js`) refuses an over-cap list BEFORE parsing one element, and an uncapped list is still parsed whole. The caps use the bound and the words the package or SQL already used: `rooms` 10, "One request holds at most 10 rooms." (`parseRequest()`, on the four booking schemas); `days` 100, "Copy at most 100 dates at once." (`calendar.ts`); payment `methods` 5 and `cancellation` 5, the SQL validator's sentences (`schema-manage-booking.sql`). `rates` 100, "Send at most 100 rates at once.", is NEW (no bound existed; one rate per slot). `schemas.ts` reaches the browser (`tenant-form.tsx`), so the 10 is a literal with a comment, not an import of `@rag/bookings`.
  - `apps/web/lib/schemas.test.ts`: six tests: four lists, each refused with ONE issue at 100,000 elements in its own words, and zod 3's words on zod 4 (a required field missing and mistyped, the document-length sentence, "Required", "Expected string, received number", "Unrecognized key(s) in object: 'extra'", "Expected integer, received float").
  - D-022 amended (zod 4, the words kept, the caps); R-64 written for what stays. T-005 fixed in the same turn: "Bookings tab" → "Applications tab (Bookings card)" at CLAUDE.md:400, decisions.md (D-147), plan/free-guests.md:39 and :182 and status.md:65, checked against `tenant-form.tsx` (tabs `Profile`, `Applications`, `Features`, `Permissions`, `Members`; the card's `<h2>Bookings`, its `Limits` section, `#bk-free`).
- **Observed (before, on next 15.5.25 / sharp 0.35.4 / zod 3.25.76):** `pnpm test --force` 13/13 tasks, 0 cached: chunker 13, openai 20, push 10, bookings 137, db 5, pipeline 376, web 243 (804). `pnpm typecheck --force` 13/13, the service-import check OK (7 roots). `pnpm audit --prod`: **11 = 1 critical, 6 high, 4 moderate**: next GHSA-2464-fhr4-w9xw (critical), GHSA-p3m5-59mp-jv5r (high), GHSA-4jqv-mc3x-m676 and GHSA-mcj8-r9mp-w47p (moderate); sharp GHSA-wq5f-xc86-pv6w; zod GHSA-mrhx-c7xc-m3w5; postcss 8.4.31 two high and two moderate; source-map-js 1.2.1 one high.
- **Observed (zod 3 → 4, the contract):** a temporary corpus (deleted after) ran 32,673 inputs over all 45 exported schemas on both versions, recording success, parsed data and every issue's path and message. Zod 3: 1,453 pass, 31,220 fail, 180 distinct messages. Zod 4 before `v3Words`: 23,318 identical, and every visible difference was a default wording ("Invalid input: expected string, received number", `Unrecognized key: "primary"`, "expected int"); 0 pass/fail flips, 0 data differences. With `v3Words`: **the first message, the one `firstError()` shows, is identical on all 32,673**; 31,972 fully identical. 701 differ only after the first issue: zod 4 runs a length check on a value that already failed its type (`z.array(...).max(3)` on a string adds "String must contain at most 3 character(s)"), and skips a bound after a failed `.int()`. `firstError()` is the only reader of `.issues` in apps/web (grep), so none reaches a person.
- **Observed (the flaw itself):** one million empty `rooms` against the same object schema with `.max(10)`: zod 3.25.76 (installed in a scratch directory) made **2,000,001 issues in 1,136 ms, heap +379 MB**; zod 4.6.7 made **1 issue in 2 ms, +0 MB**, "One request holds at most 10 rooms.".
- **Observed (after):** `pnpm test --force` 13/13 tasks, 0 cached: chunker 13, openai 20, push 10, bookings 137, db 5, pipeline 376, **web 249** (the six new; 810). `pnpm typecheck --force` 13/13. Nothing listened on :3000 throughout; `pnpm build --force` 7/7 tasks, "▲ Next.js 15.5.28", "Compiled successfully in 19.0s", 6/6 static pages, shared JS 102 kB, `/platform` 47.2 kB (173 kB first load; no before figure was taken). Rule 2's grep over `apps/web/.next/static/`: **0 lines**; the VALUES of SUPABASE_SERVICE_ROLE_KEY, SUPABASE_SECRET_KEY, OPENAI_API_KEY, DATABASE_URL and the `d` of TENANT_SIGNING_JWK and VAPID_PRIVATE_JWK, all set in `.env`: in 0 of 140 files. `verify`: run 1 225 PASS, 2 FAIL ("roles: probe setup — create owner: fetch failed" and the notify feed check); run 2 242 PASS, 1 FAIL (a different check, "TypeError: fetch failed"); **run 3 243/243**, "OK — the database layer is wired correctly." `rooms`: run 1 stopped at "Could not load the rate kinds: TypeError: fetch failed"; **run 2 57/57**, "ALL ROOMS CHECKS PASS". Neither script loads next, sharp or zod. `pnpm audit --prod`: **5 = 0 critical, 3 high, 2 moderate**, all `next > postcss` 8.4.31 and `postcss > source-map-js` 1.2.1 (R-64).
- **The chatbot baselines:** villa's tool definitions (`plan/tables-phase0-tools.mjs villa`) **byte-identical** to `villa-tools-post-villa-prices.txt` (1480 bytes, `diff --strip-trailing-cr`). Northwind's prompt snapshot could not run ("No tenant \"northwind\"") and neither could harbor's tool text (no tenant): both were hard-deleted 2026-10-20, and they were not rebuilt (the user declined then). `git status -- packages/` is empty: `buildPrompt()`, `language.ts`, `dates.ts` and the tools are the same source, so `pnpm eval` was not owed and not run.
- **Why not `zod/v3`:** zod 4 ships zod 3's code at that path; it would have changed one import line and kept the flaw. **Why not next 16:** 16.4.3 pins postcss 8.5.23 and would clear R-64, but the critical needed 15.5.28 only, and a major was not asked for. **Why not a `pnpm.overrides` for postcss:** next 15.5.28 was released against 8.4.31 exactly; forcing another version under it is the user's call (R-64).
- **Trap:** zod 4's fix only protects a list that declares its maximum; an upgrade alone would have left every uncapped list on an open route (`book/quote`, `book/request`) parsed in full. And `verify`'s `fetch failed` moves between checks from run to run (Quinn saw the same on 2026-10-28): re-run it and read which check failed before suspecting the change.
- **Owed:** Quinn's browser pass (her task); the user's commit and deploy (the app is live on Vercel at 15.5.25 until then). Not run: `pnpm eval`, both isolation suites and every walk that needs `pnpm dev` (no dev server allowed; no OpenAI).
- Not committed.

## 2026-10-28 · The office app: the AI employees on a page (D-153, plan/office-app.md Phases 0–6)

- **Asked:** "create a plan to make the office runnable on a web app and has a ui. i can talk to ai employees via chat. each employees have task board. create a animated office with depart partition and put employee on the room partition sitting on their desk with their laptop", "skip the questions", "please follow your recommendations", "implement all the phase defined on the plan".
- **Built on `feat/office-app`** (a worktree, so Finn's `fix/deps-upgrade` run was not disturbed):
  - **Phase 0:** the CLI contract as George, 1.37 USD. `--resume` keeps the id; `text_delta` events arrive; a refusal is an `is_error` `tool_result` plus a `permission_denials` row; a killed turn has no `result`.
  - **Phase 1:** `withLock()` around every `office.mjs` writer, `sessions.json` (per-turn log), `snapshot()`, CRLF read as LF.
  - **Phase 2:** `office/app/server.mjs`: the token, Host and Origin checks, SSE, the spawn, Stop, the queue, the cap.
  - **Phases 3–4:** `public/` (floor.js, panel.js, office.js, text.js, office.css).
  - **Phase 5:** one real day.
  - **Phase 6:** this record, D-153, R-65.
- **Observed:**
  - `office.test.mjs` 25/25: 40 distinct ids from two racing processes; a stale lock taken; CRLF agents reported.
  - `server.test.mjs` 15/15 on a fake claude: 401, 403 by Origin, Host and missing Origin; the stream in order; `--resume` passed; no bypass flag; 402 then `overCap`; Stop leaves no fake alive; the tester queued behind the builder; a transcript read back.
  - `text.test.mjs` 3/3.
  - The walk 16/16 three times: axe 0 on the chat, board, note dialog, inbox, floor light and dark, and the phone sheet; no CSP or script error; reduced motion leaves 0 running animations.
  - Phase 5 8/8 (`plan/office-app/phase5.md`).
- **Bugs the walk caught, fixed before the commit:**
  - two overlapping loads flew a handoff's plane twice; loads now run one at a time;
  - a redraw's focus-restore fought a tab's own focus;
  - white initials on yellow failed contrast;
  - a missing transcript returned 404 to the page;
  - the CSP refused `style` attributes, so style goes through the CSSOM;
  - my own regex lost its backslash (`/s+/` stripped the letter s), and a test caught it.
- **Found:** with `core.autocrlf`, Claude Code silently drops every agent whose description holds `": "` (7 of 10, "`--agent 'ivy' not found`"). `.gitattributes` keeps them LF, and `check` names a CRLF agent. Master has no `.gitattributes` until this branch merges; its working copy is LF today.
- **Spent:** about 4.3 USD of real `claude`: Phase 0 1.37; Phase 5 run 1 0.97 and run 2 1.67; the debug turn 0.31.
- **Not done:** no commit on master and no merge (the user's hand). The browser bubble for an over-cap turn is a `<dialog>`, tested by axe and the walk, not by a person.

## 2026-10-28 · George is the office's memory: every employee reports to her

- **Asked:** "please make George as the brain, he knows all the context of this repo. he holds all the memory. every employee should report all their task to him to save to memory."
- **What:**
  - `office/office.mjs`: `MEMORY = 'george'` and ONE feed, `office/employees/george/reports.md` (`parseReports` / `renderReports`, one line shape: `- [ ] <date time> · from <who> · task|idea|gate|report · <text>`). `taskAdd`, `taskMove`, `ideaAdd` and `gate` append a report as they write, so nothing depends on an employee remembering; George's own work is not reported to her. `report --from <me> "…"` is the doer's line (what was done, the files, the numbers, what is owed); `reports [--all | --ack-all]` is George's read.
  - `REPORT_LINE` in every charter but George's (ten agent files; `hire` writes it), and `check` names a charter without it, the way it does `ORG_READ_LINE`.
  - George's charter: wake step 1 reads `reports`; § 11 says how a report is saved (`notes/work-log.md`, newest first; `owed.md` and `project-map.md` amended when one changes them), when to tick them (only after saving), and that a report is what an employee SAID while a gate and a `whats-done.md` entry are what the record PROVES.
  - `office/hooks/guard.mjs`: `reports.md` joins the files only the script writes.
- **Observed:** `node --test office/office.test.mjs office/app/server.test.mjs office/app/text.test.mjs` 48/48 (43 + 5 new: the auto reports, `report` and `--ack-all`, the charter line in `check`, no George, the guard); one run in five failed `server.test.mjs`'s watcher-burst count (2 !== 1), the timing flake seen before this change. `node office/office.mjs check` green, 11 employees.
- **Why a feed and not the inbox:** every task move in the office would otherwise land among George's real messages; a separate feed keeps the inbox for questions and lets her tick the reports in one step once saved.
- **Not done:** the office page does not show the feed (George's panel shows her inbox only); George's first wake with reports is unrun (it spends). Not committed.

## 2026-10-28 · The office's chats show no shell commands

- **Asked:** "for all that chats. please dont include the bash commands on the bot response".
- **What:** `office/app/server.mjs`: `HIDDEN_TOOLS = new Set(['Bash'])`. `slim()` marks such a call `hidden` with no summary; the turn's loop sends neither the call nor its result to the page, and the desk's state reads "running a command", never the command; `readTranscript()` leaves them out of a past chat. A hidden call still counts as refused when the guard refuses it. Read, Write, Edit, Grep and Glob lines are unchanged.
- **Observed:** office tests 48/48 on two of three runs; the third failed the known watcher-burst flake. New checks: `slim` on a Bash call; the live slow turn (the fake's Bash `pnpm test`) shows "running a command" and the string `pnpm test` appears in no event; a transcript with a Bash call still reads back with one tool.
- Not committed.

## 2026-11-03 · pnpm installed; `pnpm dev` builds the packages first

- **Asked:** "pnpm run dev. not working" (Yarn 1.22 answered: `"packageManager": "yarn@pnpm@12.5.1"`).
- **What:** pnpm was not installed on the machine, so Yarn ran instead and could not read a `pnpm@` field. `npm install -g pnpm@12.5.1` (the version `package.json` names); `pnpm install --frozen-lockfile` (+6 −38, the tree matched to the lockfile). No project file changed.
- **Then** ("3 guests + undefined children (free)" on Manage booking): `packages/bookings/dist/guest.js` was from 2026-10-21, before D-147, so `free` never reached the screen. Every package rebuilt; `turbo.json`'s `dev` now `dependsOn: ["^build"]` (a dry run lists each package's build before `web#dev`), because no package has a watcher and `dev` served whatever `dist/` was last built.
- **Then** (Manage booking, "Overnight" wrapped alone onto a second line): the room line is stacked, the name over "Overnight · 6 guests + 2 children (free)" (`manage-booking.tsx`, `.manage-room-*` in `screens.css`). Typecheck clean; not seen in a browser by me.

## 2026-11-03 · The extra-guest fee says how many guests (D-154)

- **Asked:** the number of extra guests in the price breakdown on Manage booking, the booking page and the admin page.
- **What:** `schema-extra-guest-count.sql` (the 46th file, APPLIED): `bookings.extra_guests`, backfilled, kept by `bookings_compute_extra_guests` beside the fee from the same `unit_quote()` row; `guest_stay()` with `price.extra_guest_count`; schema-free-guests.sql's `guest_stay()` guarded on the column (trap 20). `RequestLine.extraGuests` from the quote (`priceStay()`), the stored row (`stay-detail.ts`) and, for the receipt, `unit_quote()` once per (unit, guests). `extraGuestsWords()` in `lib/party-words.ts`, drawn by `StayLines` (booking page, staff form, S-15) and Manage booking.
- **Observed:** dry run then apply; the catalog shows the column, the trigger and `extra_guest_count` in `guest_stay()`; 0 rows null after the backfill (each of the 25 reproduced its stored fee exactly). rooms 58/58 (new 24c: quoted 1, stored 1, kept 1 through a direct write of 9, 4 guests stores 2 at 50000). web tests 251 (two new for the words), typecheck 13/13. verify 241/243: the two FAILs are check 27 (`roles: bookings cannot be switched off while a booking is live` and its twin), whose probe bookings are dated 2026-10-01/02 and so are no longer live on 2026-11-03: a dated fixture, not this change.
- **Trap avoided:** replacing `bookings_compute_during()` a sixth time (traps 20, 25); working the count out on read from a standard staff can edit later.
- **Not done:** no browser look; not committed.

## 2026-11-03 · No form button is disabled for a gap (D-155)

- **Asked:** submit / Next / Continue buttons should not be disabled; people were hunting for what was missing.
- **What:** `components/missing-note.tsx` (`useMissingGate()`, `<MissingNote>`) and `lib/missing.ts` (`firstMissing()`, pure, 3 tests). Each form lists its gaps in fill order with the field's id; the button is disabled only while busy. A click with a gap: the sentence in the danger tone with `role="alert"`, the field focused, scrolled into view and marked `aria-invalid` until edited. Applied to the booking page (Continue with a field per step; the per-room guest inputs gained ids; Send request), the staff booking form (including "the price is still loading"), Holidays (save, copy), Promos, Slots, Knowledge base (staff and platform), Rooms (type, room add, rename: unchanged closes, Save details / rates: "Nothing has changed yet."), the stay page's note and move, the proof review, the confirm dialog's required note (`required` → `aria-required`: spaces passed the browser), Members, login, password reset, Manage booking (look up, proof, See the price, Ask to move).
- **Left disabled, on purpose:** in-flight requests; Confirm on a clash (trap 21); navigation, permissions, a taken room; the chat's empty Send.
- **Observed:** web 254, typecheck clean; in a browser on villa's booking page, Continue enabled and the click said "Enter your name and mobile number." (alert) with `#name` focused and `aria-invalid="true"`; the page's only console error is the pre-existing `favicon.ico` 404.
- **Not done:** the staff forms seen in a browser; the axe pass; not committed.

## 2026-11-14 · Security headers on every response (D-156; audit B-2 / S-1)
- **Asked:** fix the audit one by one, starting with the missing security headers.
- **What:** `apps/web/lib/security-headers.mjs` (+ `.d.mts`, 9 tests) gives every page and route a measured CSP, `frame-ancestors 'none'` + `X-Frame-Options: DENY`, HSTS, nosniff, `Referrer-Policy`, `Permissions-Policy: microphone=(self)`; `next.config.mjs` applies it and drops `X-Powered-By`; `lib/schemas.ts` runs zod `jitless`.
- **Why it matters:** a page on any domain could frame S-15 or `/platform` and steer a signed-in click onto Confirm, Verify payment or Archive tenant. The CSP is also the second wall behind React's escaping if model or tenant text ever reaches HTML.
- **Observed:** `plan/security-headers-walk.mjs` 29/29 against `next start`. The first run showed two things a template would have hidden: `upgrade-insecure-requests` breaks `next start` on http://localhost (removed), and zod 4's eval probe raised a violation on `/platform` (jitless). Framing check: Chrome logged "Framing 'http://localhost:3000/' violates … \"frame-ancestors 'none'\"" for S-3 and `/platform`.
- **Trap avoided:** headers() runs at build on Vercel; `SUPABASE_URL` must be present then, or the proof PDF frame fails closed.
- **Not done:** the proof PDF iframe, Read aloud and the signed-in platform under the CSP; not committed.

## 2026-11-14 · Login and reset are rate limited (D-157; audit B-4 / S-2)
- **Asked:** the next audit finding: no limit on staff and super-user login or password reset.
- **What:** `allowAuth()` and the key builders in `apps/web/lib/rate-limit.ts` (6 new tests); the staff session and password-reset routes call it before Supabase Auth; `packages/db/sql/schema-platform-rate-limit.sql` (the 47th, applied) gives the platform's two doors `platform_rate_allow()` on the publishable key, called by `allowPlatformAuth()` in `lib/platform-auth.ts`; verify 229b–229e; `plan/auth-rate-limit-walk.mjs`.
- **Why it matters:** password guessing had no ceiling, and because Supabase counts the SERVER's address, one attacker could trip its limit and lock every member out, or burn the email quota with resets.
- **Observed:** walk 5/5 (staff 401×10 → 429 from one address; platform 401×10 → 429 for one account across eleven addresses; reset 200×3 → 429; rate_windows count 11; no clear text in the platform table); verify's new 4 pass (245/247 overall, check 27's dates as before); the security-headers walk's real login still passes.
- **Trap avoided:** the platform function is callable by anyone holding the publishable key, so it takes only hashed keys of one shape and bounded numbers; a direct call can only count, exactly as the route would.
- **Not done:** failed logins in the audit log; Supabase's own limit (dashboard); not committed.

## 2026-11-14 · A failure tells the visitor nothing internal (D-158; audit B-6 / S-3)
- **Asked:** the next audit finding: Postgres and OpenAI error text reached anonymous visitors.
- **What:** `apps/web/lib/error-body.ts` (`errorBody()`, `newRequestId()`, 7 tests); `lib/route.ts`'s `errorResponse()` and the chat stream's `error` event call it; `lib/chat-stream.ts` shows the server's words without OpenAI/.env advice.
- **Why it matters:** every 500 used to carry the thrown message: constraint, function and column names from Postgres, and from OpenAI a 401 body with a fragment of our key, on routes anyone can call.
- **Observed:** with an invalid key on `next start`, JSON 502 "…(ref 63e78b68)" + `x-request-id`, the stream's error event the same, the log `[error] 502 ref 63e78b68: OpenAI rejected the API key …`; 401/400/404 bodies unchanged; web 275.
- **Trap avoided:** OpenAI's 401 and 429 used to pass through as themselves, so the browser was told IT was unauthenticated or rate limited; the chat client then blamed OpenAI for our own chat limit's 429.
- **Not done:** Postgres words in 4xx from `fromPostgrest()` (staff and platform only); not committed.

## 2026-11-14 · OpenAI calls have time limits, stop with the tab, and answers have a cap (D-159; audit B-5)
- **Asked:** the next audit finding: OpenAI calls had no timeout and no output cap.
- **What:** `packages/openai/src/index.ts`: `EMBED_TIMEOUT_MS`, `CHAT_TIMEOUT_MS`, `STREAM_TIMEOUT_MS`, `callSignal()` (timeout + the caller's signal), `abortedAs()` (499 for the caller, 504 for a timeout, with `partial`), `maxTokens` / `failOnLength` on both chat calls; `packages/rag/src/constants.ts` `ANSWER_MAX_TOKENS = 1000`; `answer.ts` `answerLimits()` on the four answer calls and `signal` on both entry points; the chat route passes `request.signal`.
- **Why it matters:** a hung OpenAI connection held a function until the platform killed it; a closed tab kept generating on our account; and an answer had no ceiling, so a confused or injected model could write at length for nothing.
- **Observed:** openai 26 (6 new), pipeline 376, web 275, typecheck 13/13; the cap from 370 stored replies (longest 1,303 chars).
- **Trap avoided:** a capped stream still ends with `[DONE]`; without reading `finish_reason` a cut answer would be saved as complete.
- **Trap hit:** `next build` while the user's `pnpm dev` ran (trap 16): /t/villa answered 500 until they restarted it. Check port 3000 before building.
- **Seen live** after a new OpenAI key (the old one had expired, 401): live on 2026-11-14 (new key, villa, `pnpm dev`): a documents answer (cook, deposit, extension) streamed 116 deltas to `done` under the cap; the same question with the connection closed after the first delta saved `Yes, […answer interrupted]` (26 chars, the whole reply ~600).
- **Not done:** the OpenAI spend cap (dashboard); not committed.

## 2026-11-14 · CI (D-160; audit B-7)
- **Asked:** the next audit finding: no CI.
- **What:** `.github/workflows/ci.yml`: frozen install, typecheck (with the service-import check), every package's tests (`--continue`), the build with no `.env`, Rule 2's secret-name grep on the browser bundle, `pnpm audit --prod --audit-level=critical`.
- **Why it matters:** `master` went red on 2026-11-03 (`guest.test.ts`) and nothing said so; every rule this repo enforces by a command was enforced only when someone remembered to run it.
- **Observed:** the same commands in a clean worktree with no `.env`: typecheck 13/13, tests 12/13 (only `guest.test.ts`, B-1), build 7/7, grep clean, audit exit 0 (3 high, 2 moderate, build-time postcss / source-map-js).
- **Trap avoided:** without `--continue`, turbo stopped at the first failing package and 4 packages' tests never ran.
- **Not done:** the first run on GitHub (not pushed); branch protection and tags (GitHub settings); the postcss bump; not committed.

## 2026-11-14 · `pnpm test` is green again (audit B-1)
- **Asked:** the audit's first item: `master` red since D-154 (`8215020`).
- **What:** `packages/bookings/src/guest.test.ts`: the expectation gained `extraGuestCount: null`, and a new case reads a count that `guest_stay()` sends (2).
- **Why it matters:** a red suite hides the next real failure behind a known one; with CI (D-160) it would have failed every push.
- **Observed:** bookings 138/138; every package's tests 13/13.
- **Trap avoided:** the fix was in the TEST, not the parser: an absent count from an older `guest_stay()` must stay null ("not known"), and changing the parser to 0 would have made the test pass by printing "0 extra guests" where nobody knows.

## 2026-11-14 · A rescheduled stay keeps its free child (D-161; audit B-3)
- **Asked:** the audit's B-3: approving a reschedule drops `free_guests` and `promo_id`.
- **What:** `packages/db/sql/schema-reschedule-free-guests.sql` (the 48th, applied): `decide_change()` copies `free_guests`; a comment marks it, and `schema-manage-booking.sql`'s older definition is guarded on that comment. verify 154b.
- **Why it matters:** a stay of "4 guests + 1 child (free)" became "4 guests" the moment staff approved a date change, on every screen and in the guest's own Manage booking, with no error anywhere.
- **Observed:** live body before/after (no `b.free_guests` → present), grants unchanged; the guard proven both ways in a rolled-back transaction; verify 154b PASS, 154 PASS.
- **Not a bug:** the promo. D-108 decided a move carries no promo, and the guest's quote is priced that way; the user kept it. Changing it would have meant changing the quote too, or charging a price the guest was never shown.
- **Trap avoided:** trap 23's cousin: a column WITH a default is the one an old named-column insert forgets silently. Trap 20: the old definition is guarded, or re-running the older file puts the bug back.
- **Not done:** not committed.

## 2026-11-14 · The change doors count toward the lockout; price quotes are limited (D-162; audit S-4, S-5)
- **Asked:** the last two code items of the audit's security list.
- **What:** `packages/bookings/src/changes.ts`: `guestStay()` before `request_change()` / `withdraw_change()`; `apps/web/app/api/t/[tenant]/book/quote/route.ts`: `allowSpend()` with `QUOTE_REQUESTS_PER_WINDOW = 60` (`lib/rate-limit.ts`); `plan/guest-doors-limit-walk.mjs`.
- **Why it matters:** the Manage booking lockout (5 misses an hour) had a back door: the change form, where a miss was rolled back with the error, so a stranger who knew a reference could guess emails and phones there without limit. And every price check on the open booking page ran up to 70 price calls with no limit at all, which also let anyone try promo codes by dictionary.
- **Observed:** walk 3/3 (60 × 200 then 429; 5 misses then locked); the phase-6 Manage walk 4/4 (the right guest unaffected); tests and typecheck 13/13.
- **Trap avoided:** a miss recorded inside a function that then RAISES is no miss at all: the raise rolls it back. Record a miss in a call that returns.
- **Not done:** not committed.

## 2026-11-14 · Sessions can be revoked (D-163; audit S-6)
- **Asked:** the audit's S-6: a session cookie could not be revoked.
- **What:** `packages/db/sql/schema-sessions.sql` (the 49th, applied); `apps/web/lib/admin-auth.ts` (`readSessionCookie`, `sessionLive`, `openStaffSession`, `closeStaffSession`; the five-part cookie) and `lib/platform-auth.ts` (the same, 4 hours); both session routes open and close rows; `setPasswordWithToken()` ends every session; verify 229f–229k; `plan/sessions-walk.mjs`.
- **Why it matters:** before, logging out only cleared the cookie in one browser. A copy (a shared computer, a stolen laptop profile, a leaked header) stayed good for up to 12 hours, through a logout AND a password change, and the platform cookie reaches every tenant.
- **Observed:** verify 6/6 new; the walk 3/3 (a replayed cookie 200 → 401 after logout while the other device stays 200; a new password ends the other device and says so; the platform the same, 4.00 h); 12 staff screens still load; tests and typecheck 13/13.
- **Trap avoided:** the user is never an argument: every session function reads `auth.uid()` from the token, so a function callable by any signed-in token still cannot touch another person's sessions. And the reset link's access token is a real Supabase token for that user, so revoking needs no extra key.
- **Not done:** an owner's "sign this member out" button; not committed.

## 2026-11-14 · State changes only from our own pages (D-164; audit S-7)
- **Asked:** the audit's S-7: CSRF relied on SameSite=Lax alone; JSON was parsed from any content type.
- **What:** `apps/web/lib/same-origin.ts` and its 7 tests; `withRoute()` (`lib/route.ts`) runs it before anything else; `plan/same-origin-walk.mjs`.
- **Why it matters:** SameSite stops a cross-SITE post, but a sibling subdomain is the same site, so once the app shares a custom domain with anything else, that page could post to a staff route with the staff cookie. And a plain HTML form could send a JSON-shaped body as text/plain, which the routes parsed.
- **Observed:** walk 5/5, including a real browser: our own page 200, a foreign page's credentialed post refused 403 in the network log; tests and typecheck 13/13.
- **Trap avoided:** a missing Origin is not refused, or every walk, curl and server-side call would break; a CSRF needs a browser, and browsers send it.
- **Not done:** a POST seen on the deployment; not committed.

## 2026-11-14 · The client IP is believed only where it can be (D-165; audit S-8)
- **Asked:** the audit's S-8: every per-IP limit reads a header the client can write.
- **What:** `apps/web/lib/rate-limit.ts` `clientIpFrom()` and `clientIp()`; 4 tests; `CLIENT_IP_HEADER` in `.env.example` and `env.ts`.
- **Why it matters:** off Vercel, changing X-Forwarded-For on each request made every limit (chat spend, bookings, logins, guest lookups, quotes) a fresh allowance each time.
- **Observed:** a production build on port 3100 in a scratch worktree: 61 forged addresses became ONE count and the 61st was refused; with the header configured, real addresses counted apart and forged ones not at all. The user's dev server was not touched (trap 16).
- **Trap hit and read correctly:** a fixed window boundary split a 61-request run 4 + 57 and looked like a missed limit; the rows said why. Rerun inside one window: 60 then 429.
- **Not done:** the forged-header check on Vercel itself; not committed.

## 2026-11-14 · Only the drain can drain (D-166; audit S-10)
- **Asked:** the audit's S-10, after the user asked what it meant ("drain" is emptying the notification queue; a "chat token" is the server's per-request pass, not an AI token).
- **What:** `packages/db/src/tenant-client.ts` (`notifier` shape, `notifierClient()`); `apps/web/lib/notify.ts` drains on it; `packages/db/sql/schema-notify-drain.sql` (the 50th, applied); the old definitions guarded; verify 176–181 moved and 181b added; bookings isolation 31c–e moved.
- **Why it matters:** with a leaked guest-request token, someone could have silenced staff phones for new bookings and payment proofs, or switched their devices off, without any trace in the app.
- **Observed:** verify's notify checks all pass, 181b refuses chat, staff and owner tokens; the app's real drain took a re-queued row live and the row was restored.
- **Trap hit:** a one-character slice bug in the generator turned `revoke` into `evoke` in the old file; the diff showed it, the file was restored from git and regenerated before anything ran.
- **Not done:** the isolation suite run (needs northwind); not committed.

## 2026-11-14 · A token updates only a booking's status and decision note (D-167; audit S-11)
- **Asked:** the audit's S-11: unlogged staff edits of a booking's guest details, notes, hold and source.
- **What:** `packages/db/sql/schema-booking-columns.sql` (the 51st, applied); rooms 24c and 41 adjusted; verify 229l.
- **Why it matters:** no screen edited those columns, but a staff token used directly could change a guest's phone number or email with no trace. Now Postgres refuses it, for every role, owners included.
- **Observed:** 30 writable columns → 2; verify 229l, rooms 58/58, the Manage booking walk 4/4.
- **Trap avoided:** a column grant would break any INVOKER function or trigger that updates other booking rows; the catalog showed all eight are definers before anything was applied.
- **Not done:** not committed.

## 2026-11-14 · A web booking always carries consent (D-168; audit S-12)
- **Asked:** the audit's S-12: the booking function was callable without the consent wrapper.
- **What:** `packages/db/sql/schema-consent-only.sql` (the 52nd, applied) and the guard in `schema-free-guests.sql`; `requestBooking()` always through the wrapper; rooms, isolation and verify adjusted.
- **Why it matters:** the Data Privacy Act groundwork (D-130) records which policy version a guest agreed to; a booking made around the wrapper would have had none. Now Postgres refuses it.
- **Observed:** execute revoked from tokens, kept for the wrapper and service_role; verify (only check 27's dates) and rooms 58/58 after the fix below.
- **Trap hit:** PostgREST matches a function by the argument names sent; the wrapper's `p_promo_code` has no default, so 18 checks that left it out hit PGRST202 until every caller sent it.
- **Not done:** not committed.

## 2026-11-14 · Reset links point to a configured address (D-169; audit S-13)
- **Asked:** the audit's S-13: the reset email's link was built from the request's Host header.
- **What:** `apps/web/lib/app-origin.ts` and its tests; both password-reset routes; `APP_URL` documented.
- **Why it matters:** the link carries the recovery token; it must only ever point at this site. Before, only Supabase's allowlist stood in the way.
- **Observed:** tests 5/5; both routes 200 on `pnpm dev`.
- **Not done:** the allowlist check in the Supabase dashboard (the user's); not committed.

## 2026-11-14 · Booking references from a cryptographic source (D-170; audit S-14)
- **Asked:** the audit's S-14: references from `random()`; a collision gives a 500.
- **What:** `packages/db/sql/schema-booking-reference.sql` (the 53rd, applied); the old definition guarded.
- **Why it matters:** a reference is half of what Manage booking asks for; it should not come from a predictable generator, and a used one must be recognised where the unique rule actually lives.
- **Observed:** 3,000 draws, all distinct, all 30 letters used evenly; rooms 58/58; verify unchanged.
- **Not fixed, recorded:** a simultaneous draw of the same reference (~1 in 729 million per pair); not committed.

## 2026-11-14 · Uploads are sized before they are read (D-171; audit S-16)
- **Asked:** the audit's S-16: an upload without a Content-Length was read into memory before its size was checked.
- **What:** `apps/web/lib/upload-size.ts` and its tests; the voice, proof, room-photo and brand-image routes call it first.
- **Why it matters:** a request that hides its size could make the server buffer much more than the limit; off Vercel nothing else would stop it.
- **Observed:** tests 3/3; a chunked upload refused 411 on `pnpm dev`, a normal one unaffected.
- **Not done:** not committed.

## 2026-11-14 · No known vulnerabilities in production dependencies (D-172; audit S-15)
- **Asked:** the audit's S-15 (postcss advisories under next); the user chose a pnpm override.
- **What:** two overrides in `pnpm-workspace.yaml`; the lockfile.
- **Why it matters:** the build ran a CSS tool with known path-traversal and denial-of-service advisories; CI's audit can now be raised from "critical" to "high" with nothing failing.
- **Observed:** audit clean, tests, typecheck and build green, 29/29 pages and screens in a browser, all on a scratch build.
- **Owed by the user:** `pnpm install` and a dev restart. Not committed.

## 2026-11-14 · The booking page's bar on a phone (D-173; audit E-1, E-2)
- **Asked:** the audit's first two UX items: on a phone the Send button and the price were far below where the guest was looking.
- **What:** a bar pinned to the bottom of the booking page below 860 px: the total and "See price", then "Send request" on the Review step; it steps aside when the summary card is on screen. `plan/booking-bar-walk.mjs`.
- **Why it matters:** the audit ordered these by bookings completed: a guest who cannot find Send, or the price, leaves.
- **Observed:** walk 7/7 in Chrome at 390 px (and 390×560), screenshots in `plan/booking-bar/`; the gate still refuses a missing consent and sends nothing.
- **Caught by looking:** the first version showed an empty bar on step 1 over the Continue button; the screenshot showed it, and the bar now waits for a price.
- **Not done:** axe and a real phone (end of the batch); not committed.

## 2026-11-14 · Room cards say the price and what is left (D-174; audit E-3)
- **Asked:** the audit's E-3: room cards carried no price.
- **What:** `roomChoices()` in `@rag/bookings`; the open route `book/rooms`; the booking page's cards; `plan/room-cards-price-walk.mjs`.
- **Why it matters:** a guest choosing between six rooms could not compare them without picking each one and scrolling down to the summary.
- **Observed:** walk 4/4 on alteza, the card's price equal to the quote's, screenshots in `plan/room-cards-price/`.
- **Not done:** axe and a real phone (end of the E batch); not committed.

## 2026-11-14 · The terms before Send (D-175; audit E-4)
- **Asked:** the audit's E-4: payment and refund terms appeared only after a request was sent.
- **What:** `paymentFlow()` exposes the fee rule, refund tiers and reschedule cutoff; `apps/web/lib/booking-terms.ts` and its tests; "Before you send" on the Review step.
- **Why it matters:** a guest agrees to these by sending; learning after that the deposit is due in 24 hours, or that a cancellation refunds nothing, is how disputes start.
- **Observed:** the five lines on villa's Review step in Chrome; tests 13/13.
- **Surfaced:** both tenants have no refund tiers configured, so the page now says plainly that nothing is refunded; the user should set their real policy.
- **Not done:** not committed.

## 2026-11-14 · The receipt says to save the reference (D-176; audit E-5, the stopgap)
- **Asked:** the audit's E-5, its "at least" half: nothing reaches the guest after a request, so the receipt must make the reference unmissable.
- **What:** `components/booking-page.tsx` (the line, the Share button), a `share` icon, `screens.css`; `plan/receipt-walk.mjs`.
- **Why it matters:** the reference plus the guest's contact is the ONLY way back to a booking; a guest who closes the tab without it can neither pay nor see their stay.
- **Observed:** walk 3/3 on a throwaway tenant; Share hands over the reference and the Manage booking link; the screenshot showed the old lede repeating the line, which was trimmed.
- **Found:** `plan/legal-walk.mjs` check 3 is stale since D-155 (expects Send disabled).
- **Not done:** the guest email (audit C); not committed.

## 2026-11-14 · The date picker shades fully booked nights (D-177; audit E-6)
- **Asked:** the audit's E-6: a guest learned a night was taken only after choosing it.
- **What:** `fullNights()` and the open route `book/nights`; a `full` reason in the date field; the booking page passes the list; `plan/full-nights-walk.mjs`.
- **Why it matters:** picking a date, filling three steps, and only then hearing "already booked" loses the guest.
- **Observed:** walk 3/3, screenshot in `plan/full-nights/`: the full night struck through and shaded, named for a screen reader, not choosable.
- **Not done:** weekend/holiday marks in the picker; not committed.

## 2026-11-14 · The chat speaks to screen readers (D-178; audit E-7)
- **Asked:** the audit's E-7: answers were never announced to a screen reader.
- **What:** an announcement region and a silent `role="log"` in `components/chat-screen.tsx`; `plan/chat-announce-walk.mjs`.
- **Why it matters:** a blind guest heard "Thinking" and then nothing; the answer was on screen but never said.
- **Observed:** walk 3/3, a real streamed answer said once and whole.
- **Trap hit:** the walk first read the region while the answer was still streaming (it waited on the textarea, never disabled); fixed in the walk, the code was right.
- **Not done:** not committed.

## 2026-11-14 · The guest pages' smaller UX items (D-179, D-180; audit E-8 to E-14)
- **Asked:** the rest of the audit's UX list, items 8 to 14.
- **What:** touch targets, composer focus, a chat kept on reload, room checkbox names, one h1 per page, the slot's label, a quieter footer, a favicon, a silent separator; `plan/guest-ux-walk.mjs`; the axe pass made runnable without the deleted tenants.
- **Why it matters:** each is small; together they are the difference between a page that works on a phone and with a screen reader and one that merely renders there.
- **Observed:** the walk 15/15 in Chrome, touch emulated and with a mouse.
- **Caught by measuring:** a 37 px select (rule order), a 32 px stepper, a too-faint footer colour, and a focus rule that would have skipped keyboard-only users.
- **Not done:** E-11 (a feature); alteza's placeholder text (tenant data); not committed.

## 2026-11-18 · Custom SMTP through Resend, test sender only (R-21)
- **Asked:** how to set up SMTP for email, on a free tier; then proceed with Resend without a domain.
- **What:** the user set Resend as Supabase Auth's custom SMTP (`smtp.resend.com`, 465, user `resend`, an API key) with the sender `onboarding@resend.dev`. No code changed.
- **Why it matters:** Supabase's built-in sender capped staff email at a few an hour (R-21); custom SMTP is the fix the plan named (plan/auth-rls.md § 2.6).
- **Checked:** Resend's free plan is 3,000 emails a month and 100 a day ($0); without a verified domain it delivers only to the account's own address (resend.com pricing and the 403 knowledge-base page).
- **Observed:** a reset for `superuser_dev@yopmail.com` → Supabase `500 Error sending recovery email`; Resend's log showed it refused ("Testing domain restriction"), which proves Supabase reaches Resend with valid credentials.
- **Then:** Gmail SMTP as the stopgap (`smtp.gmail.com`, 465, an App password). The same reset `200 {}`; the email arrived.
- **Not done:** a domain to buy and verify, the sender to switch, the Auth rate limit to raise. R-21 stays open.

## 2026-11-18 · Guests get emails (D-181; audit B-10)
- **Asked:** "when customer successfull booking, they will received an email?", then "can you build that", over Gmail SMTP by hand (no domain yet; Resend later by configuration).
- **What:** `@rag/mail`, the 54th SQL file (outbox, trigger, notifier-only claim, the feature, the reply address), the drain and its one wording, `mailAfter()` on every deciding route, the platform field, the privacy line, the walk.
- **Why it matters:** a guest who booked heard nothing until they went back to Manage booking; now every decision reaches them, and a failed send never undoes or delays one (the outbox, D-116's shape).
- **Observed:** verify's 10 mail checks; four real emails through Gmail in the walk; the bundle holds no mail secret (names and the value).
- **Caught by the review:** one bad name could stall a whole batch for good within minutes; retries were spent in 2.5 minutes; re-running an older schema file would have switched guest email ON for every tenant; a cut-short run could email a guest twice; the guest's address could reach the logs; switching off did not stop the queue. Each fixed with a test seen failing first.
- **Trap hit:** two shell heredocs dropped backslashes from a regex (an "unterminated regular expression"); files with regexes are written with the editor now.
- **Not done:** the OTP; HTML email; a timely expiry email (needs the daily sweep, R-59); not merged; the user's read of the wording.

