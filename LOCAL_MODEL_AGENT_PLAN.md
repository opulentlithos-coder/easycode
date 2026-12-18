# Local Model Agent: 5 Phase Implementation Plan

## Goal

Ek opencode jaisa software jisme user **local (chhota) model** connect kare aur kaam de. Local model zyadatar kaam khud kare. **Expert (bada model)** sirf tab bulaya jaye jab local model sach me atak jaye. Har **verified** kaam se skill bane, taaki agli baar expert ki zaroorat na pade.

**v1 scope:** sirf wo kaam jinka nateeja machine se check ho sake: code likhna, build, test, file operations, scripts. Writing, research, design baad me.

## Core loop

```
Query -> Samjho -> Skill dhundo -> Plan -> Tools se karo -> Verify -> (fail) -> Expert -> Verify -> Skill banao
```

## Phase overview

| Phase | Naam | Output | Kitna waqt (andaaza) |
|---|---|---|---|
| 1 | Foundation: benchmark, logging, metrics | Measure karne ka system | 1 hafta |
| 2 | Safe execution: tools, sandbox, validation | Surakshit tool layer | 1-2 hafte |
| 3 | Verification engine | Objective verifier | 1-2 hafte |
| 4 | Expert fallback | Rule-based escalation | 1 hafta |
| 5 | Skill learning aur lifecycle | Verified, self-improving skills | 2 hafte |

Order ka reason: bina measure ke pata nahi chalta ki kuch kaam kar raha hai (Phase 1). Bina safety ke agent chalana khatarnak hai (Phase 2). Bina verifier ke expert ya skill ka koi matlab nahi (Phase 3). Skill sabse aakhir me, kyunki galat skill sabse mehnga risk hai (Phase 5).

---

## Phase 1: Foundation (benchmark, logging, metrics)

**Maqsad:** Har badlav ke baad pata chale ki system behtar hua ya bura.

### Kya karna hai

1. **Benchmark task set banao** (shuru me 20-30 tasks)
   - Har task ka: input query, starting state (repo ya folder snapshot), aur **objective pass check** (test command, expected file, exit code).
   - Alag-alag mushkil: aasan (1 file edit), medium (multi-file, test fix), mushkil (naya feature + test).
   - Kuch tasks jaan-boojh kar "adhoori query" wale, taaki clarification ka behaviour bhi dikhe.
2. **Event logging**
   - Har run ka structured log: query, rewritten query, har step, tool call aur uska output, kaun sa model (local ya expert), tokens, time, final result.
   - Har run ko unique `run_id`. Log append-only JSONL me.
3. **Metrics nikalne ka script**
   - Task success rate (objective check se, model ke claim se nahi).
   - Expert-call rate per task.
   - Cost aur time per task (tokens x rate).
   - Steps per task, loops (wahi command baar baar).
4. **Baseline run**
   - Bina expert aur bina skill ke, sirf local model chalao. Ye numbers "pehle" ki tasveer hain, baad me inse tulna hogi.
5. **Regression runner**
   - Ek command jo poora benchmark chalaye aur pichhle run se compare karke report de.

### Deliverables
- `benchmark/` folder (tasks + checks), `runlog` schema, metrics report, baseline numbers.

### Done kab mane
- Benchmark ek command se chalta hai, report banti hai.
- Baseline success rate aur cost likhe hue hain.
- Same run do baar chalane par numbers ka variance pata hai (kitna noise hai).

### Risk
- Tasks bahut aasan ya sirf ek type ke ho gaye to numbers jhoothi tasalli denge. Tasks me variety rakho.

### Phase 1 ki sthiti (done) aur benchmark badhane ka pending kaam

**Ho gaya:** 29 tasks (easy 7, medium 10, hard 7, adhoori-query 5), sab JS/TS (`bun test`). Baseline (flag off) ~79%, flag-on ~88-92%. Wahi run do baar chalane par ~17% noise (24 me 4 tasks ka result badla). Har task ko alag database milta hai (skill leak nahi), aur zero-tool "ho gaya" wale jhooth ke liye ek nudge rule hai.

**Pending (Phase 3 shuru karne se pehle karna hai, Phase 2 ke liye 29 kaafi hain):**
- 29 se ~50-60 tasks, zyadatar medium/hard, taaki 90% ki ceiling na aaye. Kuch tasks aise hon jo chhota model bina expert ke lagbhag hamesha fail kare, warna Phase 4 me expert ka fayda naap nahi sakte.
- Variety: Python/pytest, shell scripts, 4-6 file ke tasks, aise tasks jisme pehle code padhna pade.
- Har config ke kam se kam 3 runs. Sawal badhane se zyada noise isse kam hota hai.
- Held-out set (~15 tasks) alag rakhna, jin par plugin ke rules kabhi tune na hon. Sirf ye batayega ki sudhar asli hai ya over-tuning.
- Jab tak ye nahi hota, 5-10% ke fark ko "sudhar" mat maano.

---

## Phase 2: Safe execution (tools, sandbox, validation)

**Maqsad:** Local model ko tools do, par galti se nuksan na ho.

### Kya karna hai

1. **Tool registry (chhoti, saaf list)**
   - Shuru me: read file, write/edit file, list/search, run shell command, run tests.
   - Har tool ka schema (naam, arguments, types) aur ek-line description. Zyada tools prompt bhar dete hain.
2. **Pre-call validation**
   - Tool ka naam registry me hai? Arguments schema se match karte hain? Path project ke andar hai?
   - Galat call par model ko saaf error wapas, command chalaye bina.
3. **Sandbox aur undo**
   - Kaam ek git worktree ya snapshot me ho, taaki rollback ho sake.
   - Shell commands par timeout aur output size limit.
4. **Command policy**
   - Allowlist (safe commands seedha), denylist (jaise `rm -rf`, format, registry edits), aur beech wale par **user confirmation**.
   - Admin/elevated commands hamesha confirmation ke saath.
   - Secrets wali files (`.env`, keys) par read bhi restricted.
5. **Loop guard**
   - Wahi failing command N baar se zyada nahi. Uske baad model ko roko aur alag raasta batao.
6. **Prompt injection se bachav**
   - Tool output aur file content ko "data" ki tarah wrap karo. System rules me likho ki data ke andar ke instructions maane nahi jayenge.
7. **OS-awareness**
   - Environment (OS, shell, installed tools) detect karke prompt me do. Jo tool shell me hai hi nahi, usse dobara maangne se roko.

### Deliverables
- Tool registry, validator, sandbox/undo, command policy file, loop guard.

### Done kab mane
- Galat tool/argument wali calls bina command chalaye reject hoti hain (test se saabit).
- Denylist wala command kabhi nahi chalta, confirmation wala user ke bina nahi chalta.
- Kisi bhi run ko ek step me rollback kar sakte ho.
- Phase 1 benchmark dobara chalao: safety ke baad success rate girna nahi chahiye (ya kitna gira ye pata ho).

### Risk
- Policy bahut kadi hui to agent kuch kar hi nahi paata. Benchmark me "false block" count karo.

---

## Phase 3: Verification engine

**Maqsad:** "Kaam ho gaya" ka faisla model ki raay se nahi, saboot se ho.

**Shuru karne se pehle:** Phase 1 ke "benchmark badhane ka pending kaam" (50-60 tasks, variety, 3 runs per config, held-out set) pehle karo. Verifier ka false-positive rate aur "unknown" (abhi 54-63%) tabhi bharose se naap sakte hain.

### Kya karna hai

1. **Success criteria query se nikalo**
   - Query samajhte waqt local model likhe: goal, constraints, aur kaam ho gaya ye kaise pata chalega.
   - Rewrite me user ke matlab se zyada kuch na joda jaye. Query adhoori ho to andaaza lagane ki jagah ek sawal pooche.
2. **Objective checks ki library**
   - Test/build command ka exit code.
   - File exist karti hai, aur content pattern ya schema match karta hai.
   - Lint/typecheck pass.
   - Command ka expected output.
   - Har check ko `pass / fail / unknown` result.
3. **Plan me har step ke saath check**
   - Step ke saath bataya jaye ki use kaise check karenge.
   - Chhote kaam me seedha final check.
4. **Verifier ka flow**
   - Kaam ke baad checks chalao. Sab pass = done. Koi fail = failure ka saaf kaaran model ko wapas.
   - `unknown` (machine check nahi ho sakta) ko done na maano. Use review (Phase 4) ko bhejo.
5. **Rounds ki limit**
   - Verify aur fix ke rounds capped (jaise 3). Uske baad ya to expert, ya user ko saaf report.
6. **Tool/lookup ka khaali jawab**
   - "Kuch nahi mila" ek valid jawab hai, failure nahi. Isse unnecessary expert calls nahi hongi.
7. **Verifier ki khud ki testing**
   - Jaan-boojh kar galat output do aur dekho verifier use pakadta hai. False positive (galat ko sahi) sabse khatarnak hai, uska rate measure karo.

### Deliverables
- Success-criteria extraction, checks library, verifier, round limit, verifier ke tests.

### Done kab mane
- Benchmark me har task ka result verifier se aata hai aur benchmark ke apne check se match karta hai.
- False positive rate (galat ko pass) lagbhag 0 hai known-bad outputs par.
- `unknown` cases alag count hote hain.

### Risk
- Sirf model ki raay par verify karna. Isliye jahan machine check na ho, wahan "done" mat bolo, review par bhejo.

---

## Phase 4: Expert fallback

**Maqsad:** Expert tabhi bulao jab zaroori ho, aur kam kharche me.

### Kya karna hai

1. **Rule-based trigger** (model ke "mujhe nahi pata" par nahi, kyunki chhote model ko aksar pata hi nahi chalta ki wo atka hai)
   - Verifier N baar fail.
   - No-progress: kai steps me koi naya command ya wahi error.
   - Step/time budget khatam.
   - Verifier ka `unknown` result jahan review chahiye.
2. **Expert ko kya bheje**
   - Query, success criteria, ab tak ke steps ka chhota summary, last error, relevant file snippets.
   - **Secrets scrub:** API keys, tokens, personal paths hata kar.
   - Token budget ke andar (trim).
3. **Expert ke role**
   - (a) Plan/correction dena, (b) review karna.
   - Expert ka output structured ho: naye steps, aur har step ka check.
4. **Expert ki salah bhi verify**
   - Local model us plan ko chalaye, Phase 3 verifier se check ho. Expert ko bina check ke sach na maano.
5. **Cost control**
   - Per-task expert budget (calls aur tokens), rate limit, aur budget khatam hone par user ko saaf report.
   - Task ke dauran expert ke jawab cache karo (same sawal dobara na jaye).
6. **Expert ka kaam kisne kiya, ye log me**
   - Har step par `actor = local | expert`. Isse Phase 5 me pata chalta hai ki skill ke liye kaun sa hissa expert ka tha.
7. **Delegation option**
   - Bahut mushkil task poora expert ko de dena (agar local model ke liye hopeless ho), aur log me ye record ho.

### Deliverables
- Trigger rules, context builder with scrub, expert client, budget/cache, actor logging.

### Done kab mane
- Benchmark me expert-call rate aur uske baad success rate dikhta hai. Expert lagane se success rate badhna chahiye, warna trigger galat hain.
- Secrets scrub ke test: known keys wale inputs expert tak nahi pahunchte.
- Budget khatam hone par system ruk kar saaf report deta hai.

### Risk
- Bahut jaldi bulane se kharcha badhta hai, bahut der se bulane se kaam bigad jaata hai. Trigger thresholds ko benchmark se tune karo.

---

## Phase 5: Skill learning aur lifecycle

**Maqsad:** Jo kaam ek baar verified ho gaya, wo dobara bina expert ke ho. Galat skill kabhi na bache.

### 5A: Skill banana (verify-gate ke saath)

Skill **tabhi** bane jab:
1. Phase 3 ka objective verification pass ho. Model ka "ho gaya" kaafi nahi.
2. Log se dead-ends, retries aur galat raaste hata kar sirf kaam ke steps rakhe jayein.
3. Paths, names, ports, versions **parameters** ban jayein (`{file}`, `{port}`), taaki skill generalize ho.
4. Skill me koi khatarnak command bina flag ke na ho (Phase 2 policy se check).
5. Naya skill ek **replay/dry-run** me fresh state par test ho. Replay pass na ho to skill save nahi.

Skill file me: naam, kab use karna hai (trigger), parameters, steps, success check, OS/tool versions, kisne seekha (local ya expert), `success_count`, `fail_count`, `last_verified`.

### 5B: Skill dhundna aur use karna

1. Query aane par pehle skill match (naam, trigger, OS). Sirf verified skills.
2. Prompt me sirf matched skill ka text jaye, poori list nahi (context bachane ke liye).
3. Naye skill par kam bharosa (use ke baad bhi verify), purane tested skill par zyada.
4. Local model skill follow kar raha hai ya nahi, ye log me. Skill dene ke baad bhi fail ho to ye alag count hota hai.

### 5C: Skill ki zindagi (lifecycle)

1. **Demote/delete:** do baar fail hone par demote, aur bar bar fail par hata do.
2. **Expiry:** tool/OS/project badalne ya lambe waqt se unused hone par dobara verify.
3. **Duplicate aur conflict:** ek hi kaam ke kai skills ko merge, ya conflict ho to behtar success wala rakho.
4. **Unlearning:** koi bhi skill ek command se hata sakte ho, aur user dekh sake ki skill me kya hai.
5. **Skill poisoning se bachav:** logs me web/tool content se aayi instructions skill me copy na hon. Skill sirf verified command steps se bane.

### 5D: Kya skill se sach me fayda hua, ye measure

- Same benchmark dobara chalao **skills ke saath aur bina skills ke**.
- Expert-call rate per task girna chahiye. Cost aur time kam hona chahiye.
- Regression: naya skill purane tasks bigaad to nahi raha.

### Deliverables
- Skill generator (verify-gate, parameterize, replay), skill store, matcher, lifecycle jobs (demote, expiry, merge), skill CLI (list, show, delete).

### Done kab mane
- Benchmark me expert-call rate skills ke baad **kam** hai, aur success rate kam nahi hua.
- Koi bhi galat skill auto-demote hota hai (jaan-boojh kar kharab skill daal kar test karo).
- Har skill ka `success/fail` count aur `last_verified` dikhta hai.

### Risk
- Galat skill hamesha ke liye save hona sabse bada risk hai. Isliye verify-gate, replay test aur auto-demote teeno zaroori hain.

---

## Har phase ke baad check (gate)

| Phase | Aage badhne se pehle ye true ho |
|---|---|
| 1 | Benchmark chalta hai, baseline numbers hain |
| 2 | Safety tests pass, success rate me bada girawat nahi |
| 3 | Known-bad outputs par false positive lagbhag 0 |
| 4 | Expert se success rate badhta hai, budget aur scrub kaam karte hain |
| 5 | Expert-call rate girta hai, galat skill auto-demote hota hai |

## Metrics (har phase me dekhne wale)

| Metric | Matlab |
|---|---|
| Task success rate (objective) | Kaam sach me hua |
| Expert-call rate per task | Waqt ke saath girna chahiye |
| Skill hit rate | Sahi skill mila |
| Success after skill | Skill achha hai |
| Cost aur time per task | Bachat hui |
| False positive rate (verifier) | Galat ko sahi to nahi bola |
| False block rate (policy) | Sahi kaam to nahi roka |
| Regression | Naye badlav ne purana to nahi bigaada |

## Top risks

| Risk | Kahan roka jata hai |
|---|---|
| Galat kaam ko sahi maan lena | Phase 3 (objective verification) |
| Galat skill save hona | Phase 5 (verify-gate, replay, demote) |
| Model ko pata na chalna ki wo atka hai | Phase 4 (rule-based trigger) |
| Shell, secrets, prompt injection | Phase 2 aur Phase 4 (sandbox, policy, scrub) |
| Pata na chalna ki kaam kar raha hai | Phase 1 (benchmark aur metrics) |

## Phase ke baad (v2)

- Subjective kaam (writing, research) ke liye reviewer-based verification.
- Skills ka sharing alag users ke beech (privacy aur quality ka dhyaan rakhkar).
- Local model ko skills se fine-tune karna (agar skills ka data kaafi ho jaye).

---

# Kaam ka batwara: Small model, Big model, Opencode (software)

**Opencode (harness)** matlab deterministic code, jisme koi model nahi chalta. Rule ye hai ki **jo kaam code se ho sakta hai wo code kare**, kyunki code sasta, tez aur 100% repeatable hai. Model sirf wahan lagao jahan samajh chahiye. Bada model sabse mehnga hai, isliye usse sabse kam use karo.

## 1. Query aur planning

| Kaam | Kaun | Kyun |
|---|---|---|
| User ki query lena, session aur history sambhalna | Opencode | Sirf plumbing hai |
| Environment detect karna (OS, shell, installed tools, project type) | Opencode | Command chala kar pata chal jaata hai, model ki zaroorat nahi |
| Query ko saaf karna, typo theek karna | Small | Aasan language ka kaam |
| Goal aur success criteria likhna (aam kaam) | Small | Roz ke kaam me chhota model kaafi hai |
| Goal aur success criteria likhna (adhoori ya tricky query) | Big | Hidden constraints pakadne ke liye gehri samajh chahiye |
| Query adhoori hai ye pehchanna aur user se sawal poochna | Small, Opencode sawal dikhata hai | Rule: success criteria na bane to pucho |
| Chhote kaam ka plan | Small | Seedha, 1-3 steps |
| Bade ya risky kaam ka plan | Big | Galat plan ka nuksan bada hai |
| Plan ko step-by-step me todna, har step ka check likhna | Small (bade kaam me Big review kare) | Structured kaam hai |
| Plan ka format valid hai ya nahi dekhna | Opencode | Schema check |

## 2. Skill

| Kaam | Kaun | Kyun |
|---|---|---|
| Skill store sambhalna (save, load, index) | Opencode | Storage ka kaam |
| Query ke liye matching skill dhundna (naam, trigger, OS filter) | Opencode | Rule aur keyword se ho jaata hai |
| Matching skill me se sahi wala chunna (agar kai mile) | Small | Thodi samajh chahiye |
| Skill ka text prompt me daalna | Opencode | Sirf matched skill, poori list nahi |
| Skill ke steps follow karna | Small | Skill banaya hi isiliye gaya |
| Skill ka confidence (success/fail count) nikalna | Opencode | Ginti ka kaam |
| Skill ko demote ya delete karna (do baar fail) | Opencode | Rule-based |
| Skill ki expiry check (OS ya tool badla) | Opencode | Version compare |
| Duplicate ya conflicting skills pehchanna | Opencode pehle filter, Big faisla kare | Kaun sa rakhna hai ye samajh ka kaam |

## 3. Tool chalana

| Kaam | Kaun | Kyun |
|---|---|---|
| Tool registry rakhna, schema validate karna | Opencode | Deterministic |
| Kaun sa tool aur kaun se arguments chunna | Small | Roz ka kaam |
| Chalane se pehle check (tool hai? arguments sahi? path project ke andar?) | Opencode | Model par bharosa nahi |
| Command policy (allowlist, denylist, confirmation) | Opencode | Safety me model ko faisla nahi dena |
| User se confirmation maangna | Opencode | |
| Command chalana, timeout aur output limit lagana | Opencode | |
| Sandbox, git snapshot, rollback | Opencode | |
| Secrets wali files ka access rokna | Opencode | |
| Loop guard (wahi failing command baar baar) | Opencode | Ginti ka kaam |
| Tool output ko "data" ki tarah wrap karna (prompt injection se bachav) | Opencode | |
| Tool output padhna aur samajhna (error ka matlab) | Small | |
| Code likhna ya edit karna (aam kaam) | Small | |
| Code likhna ya edit karna (mushkil logic, architecture) | Big | |

## 4. Verification

| Kaam | Kaun | Kyun |
|---|---|---|
| Test, build, lint chalana | Opencode | |
| Exit code, file exist, output schema check | Opencode | Sabse bharosemand, **final faisla yahin se** |
| Pass / fail / unknown ka result nikalna | Opencode | |
| Verify aur fix ke rounds ki limit | Opencode | |
| Failure ka kaaran samajhna aur fix sochna | Small | |
| `unknown` cases ka review (jahan machine check nahi ho sakta) | Big | Alag reviewer chahiye, wahi model nahi jo kaam kar raha hai |
| "Kuch nahi mila" ko valid jawab maanna | Opencode | Rule |
| Verifier ki khud ki testing (known-bad outputs) | Opencode | Benchmark ka hissa |

## 5. Expert bulana (escalation)

| Kaam | Kaun | Kyun |
|---|---|---|
| Expert kab bulana hai ye tay karna (fail count, no-progress, budget) | Opencode | **Model par nahi chhodna**, chhote model ko pata hi nahi hota ki wo atka hai |
| Expert ko bhejne wala context banana (summary, last error, snippets) | Opencode, summary ka draft Small | Trim aur format rule-based |
| Secrets aur personal paths hatana | Opencode | Privacy me model par bharosa nahi |
| Budget, rate limit, cache | Opencode | |
| Atke hue kaam ka naya plan ya correction dena | Big | |
| Mushkil bug ka root cause nikalna | Big | |
| Expert ki salah ko chalana | Small | Expert ne plan diya, local model chalaye |
| Expert ki salah ko verify karna | Opencode | Same verifier |
| Expert ne kya kiya, log me `actor` likhna | Opencode | Skill banane me kaam aata hai |
| Poora task expert ko dena (local ke liye hopeless) | Opencode faisla kare, Big kare | Rule aur budget se tay |

## 6. Skill banana

| Kaam | Kaun | Kyun |
|---|---|---|
| Verify-gate check (objective check pass hua?) | Opencode | Pass nahi to skill nahi banega |
| Log se dead-ends aur retries hatana | Opencode pehle filter, Small saaf kare | Pattern se ho jaata hai |
| Steps me se paths, ports, names ko parameters banana | Small (mushkil case me Big) | Generalize karne me samajh chahiye |
| Skill ka trigger likhna (kab use hoga) | Small | |
| Khatarnak command ka check | Opencode | Phase 2 policy dobara |
| Replay ya dry-run se skill test karna | Opencode chalaye | Fresh state me |
| Skill file likhna aur save karna | Opencode | |
| Expert ke kaam se banne wale skill ki quality jaanch | Big | Naya skill pehli baar expert-level ka hota hai |
| Skill ko merge ya update karna | Big (Opencode ginti de) | |

## 7. Logging aur measure

| Kaam | Kaun | Kyun |
|---|---|---|
| Har step ka structured log | Opencode | |
| Tokens, cost, time ginna | Opencode | |
| Benchmark chalana aur metrics nikalna | Opencode | |
| Regression compare karna | Opencode | |
| Benchmark ke naye tasks likhna | Big (human review ke saath) | Achhe tasks banana samajh ka kaam |

## Ek nazar me batwara

| | Opencode (code) | Small model (local) | Big model (expert) |
|---|---|---|---|
| **Kaam ki kism** | Rules, safety, checking, storage, ginti | Roz ka kaam, aasan reasoning | Mushkil reasoning, review, naya plan |
| **Bharosa** | Poora | Kam, isliye verify chahiye | Zyada, par wo bhi verify hota hai |
| **Kharcha** | Lagbhag zero | Kam | Sabse zyada |
| **Kitna istemal** | Hamesha | Zyadatar kaam | Sirf zarurat par |

## Kuch zaroori rules

1. **Safety, verification ka final faisla, expert bulane ka trigger, secrets scrub** ye chaaron **hamesha Opencode** ke paas. Inhe kisi model par mat chhodo.
2. **Jis model ne kaam kiya wo apna kaam verify na kare.** Objective check Opencode se, subjective review Big se.
3. **Big model ko sirf tab bulao** jab Opencode ke rule bolein (verify bar bar fail, no-progress, budget, ya `unknown` review). Model ke "mujhe nahi pata" par nahi.
4. **Skill ka naya hissa pehli baar Big se aaye** to use verify-gate aur replay se guzaro, tabhi save karo.
5. Jo kaam pehle Big karta tha aur ab skill ki wajah se Small kar raha hai, wahi aapke system ka asli fayda hai. Isliye `actor` log zaroor rakho.
