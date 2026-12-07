# Hybrid Advisor: Local LLM + Big LLM setup guide

Is feature me do model saath kaam karte hain:

| Role | Model | Kaam |
|---|---|---|
| **Local (karigar)** | Tumhara apna ~30B model (Ollama / vLLM / LM Studio) | Session ka main model. Saare tools (shell, read, edit...) yahi chalata hai |
| **Big (ustaad / expert)** | Claude / Gemini / OpenAI | Sirf salah deta hai. Local `ask_expert` tool se steps aur commands poochta hai, phir khud chalata hai |

Jo steps sach me chal jaate hain (verified), woh **learned skill** ban kar save hote hain. Agli baar local model wahi skill
use karta hai aur big model se nahi poochta. Dheere-dheere big model par dependency kam hoti hai.

> Branch: `hybrid-advisor`. Feature flag `hybrid_advisor` ke peeche hai (default **off**). Design aur roadmap ke liye
> `HYBRID_LLM_PLAN.md` dekho.

---

## 1. Kya chahiye

- Ye repo, `hybrid-advisor` branch par, aur **Bun 1.4+**
- Local model chalane ke liye GPU/RAM. 30B model Q4 me ~18–20 GB VRAM, ya 32 GB+ unified memory (Mac)
- Big model ki API key (Anthropic / OpenAI / Google), ya un providers ka koi aur login

```bash
git checkout hybrid-advisor
bun install
```

---

## 2. Local LLM setup (secondary / karigar)

### Option A: Ollama (sabse aasaan)

```bash
# 1. Ollama install karo: https://ollama.com/download
# 2. Model pull karo (coding ke liye recommended)
ollama pull qwen3-coder:30b
# 3. Check karo ki server chal raha hai
ollama list
```

**Context window badhao.** Ollama ka default chhota hota hai, aur agent ko 32k–64k chahiye. Ek Modelfile banao:

```
FROM qwen3-coder:30b
PARAMETER num_ctx 65536
```

```bash
ollama create qwen3-coder-64k -f Modelfile
```

Memory bachane ke liye (optional) Ollama start karne se pehle ye env set karo:

```bash
OLLAMA_FLASH_ATTENTION=1
OLLAMA_KV_CACHE_TYPE=q8_0
```

OpenCode Ollama ko `http://127.0.0.1:11434` par **apne-aap dhoondh leta hai**. Sirf tab config chahiye jab Ollama kisi aur
machine ya port par ho:

```jsonc
{
  "providers": {
    "ollama": { "settings": { "baseURL": "http://192.168.1.50:11434/v1" } }
  }
}
```

Tool calling zaroori hai: model ki capabilities me `tools` hona chahiye. Qwen3-Coder me hai.

### Option B: vLLM / LM Studio

Dono ke provider pehle se bane hain (provider id `vllm` aur `lmstudio`). Server chalao, aur alag URL ho to upar jaisa
`providers.<id>.settings.baseURL` set karo.

### Check karo

```bash
bun dev models | grep -i ollama     # Windows PowerShell: bun dev models | Select-String ollama
```

Model ka naam `ollama/<model>` format me dikhna chahiye, jaise `ollama/qwen3-coder-64k`. Config me yahi naam likhoge.

---

## 3. Big LLM setup (primary / expert)

API key ek baar login karke save kar do (key config file me likhne ki zaroorat nahi):

```bash
bun dev auth login anthropic      # ya: openai, google
bun dev auth list                 # check: login dikh raha hai?
```

Ya provider ka env variable set karo (jaise `ANTHROPIC_API_KEY`). Expert model ka naam bhi `provider/model` format me hota
hai, jaise `anthropic/claude-sonnet-5-5`. Exact naam `bun dev models` se dekh lo.

---

## 4. Config file: dono models ko jodna

Config file kahan rakhein:
- **Sab projects ke liye:** `~/.config/opencode/opencode.jsonc`
- **Sirf ek project ke liye:** us project me `opencode.jsonc` ya `.opencode/opencode.jsonc`

### Minimum config

```jsonc
{
  "$schema": "https://opencode.ai/config.json",

  // Local model = session ka main model (karigar)
  "model": "ollama/qwen3-coder-64k",

  "experimental": {
    // Feature on karo (opt-in flag)
    "hybrid_advisor": true,

    "hybrid": {
      // Big model = expert (ustaad)
      "expert": "anthropic/claude-sonnet-5-5"
    }
  }
}
```

Flag config ki jagah env se bhi on kar sakte ho: `OPENCODE_FLAGS=hybrid_advisor`.

### Poora config (saare options)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "ollama/qwen3-coder-64k",

  "experimental": {
    "hybrid_advisor": true,
    "hybrid": {
      "expert": "anthropic/claude-sonnet-5-5",
      "delegate_agent": "expert-worker",   // local na kar paaye to kaam is agent ko jaata hai (section 5)
      "max_consults_per_turn": 3,          // ek user message par expert se kitni baar pooch sakta hai
      "max_consults_per_session": 10,      // poore session me kitni baar
      "escalate_after": 2,                 // same step itni baar fail → "expert se poochho / delegate karo" reminder
      "learn": true,                       // verified steps ko skill banao
      "skills_directory": "~/my-learned-skills", // default: <data>/hybrid/skills
      "review": "always",                  // expert kaam ko review kare: off | consulted | always (default: always)
      "human_feedback": "learned",         // user se rating: off | manual | learned | always
      "trace": "basic",                    // default trace level: off | basic | full
      "trace_retention_days": 30           // purani trace files itne din baad delete
    }
  },

  // Shuru me har shell command par permission maango, kyunki expert ke commands bhi chalenge
  "permissions": [{ "action": "shell", "resource": "*", "effect": "ask" }]
}
```

| Option | Default | Matlab |
|---|---|---|
| `expert` | — (zaroori) | Big model `provider/model`. Iske bina `ask_expert` tool error deta hai |
| `delegate_agent` | — | L2: local steps ke baad bhi fail ho to is subagent ko kaam do |
| `max_consults_per_turn` | 3 | Ek turn ka expert budget |
| `max_consults_per_session` | 10 | Session ka expert budget |
| `escalate_after` | 2 | Kitni failures ke baad reminder |
| `learn` | true | Skills save karo |
| `skills_directory` | `<data>/hybrid/skills` | Learned skills ka folder |
| `review` | always | Turn ke baad expert poori chat aur asli tool output dekh ke verdict aur lessons deta hai (section 6.1) |
| `human_feedback` | manual | User rating kaise li jaye (section 6.2) |
| `trace` | off | Default tracing level |
| `trace_retention_days` | 30 | Trace files kitne din rakhein |

---

## 5. (Optional) Jo local na kar paaye, woh big model khud kare

Ek subagent banao jo big model par chale aur normal tools use kare:

```jsonc
{
  "agents": {
    "expert-worker": {
      "mode": "subagent",
      "model": "anthropic/claude-sonnet-5-5",
      "description": "Finishes a task the local model could not, using normal tools. Give it the goal, the plan so far and the failing output.",
      "steps": 30
    }
  },
  "experimental": {
    "hybrid_advisor": true,
    "hybrid": { "expert": "anthropic/claude-sonnet-5-5", "delegate_agent": "expert-worker" }
  }
}
```

Expert ke corrected steps ke baad bhi local fail hota rahe, to plugin use reminder deta hai ki `subagent` tool se
`expert-worker` ko kaam de. Expert-worker jo commands chalata hai, unse bhi skill banti hai, taaki agli baar local khud kar sake.

---

## 6. Chalana

```bash
bun dev                                   # TUI, current folder me
bun dev /path/to/project                  # kisi project me
bun dev run "python install karo"         # bina TUI, ek prompt
```

(Installed `opencode` binary me ye branch aane ke baad `bun dev` ki jagah `opencode` likhoge.)

### Kya hota hai (example: "python install karo")

1. Plugin learned skills me dhoondhta hai. Pehli baar kuch nahi milta.
2. Local model `ask_expert` call karta hai. Plugin machine ki details (OS, shell, folder) apne-aap jodta hai aur secrets hata deta hai.
2b. **Local ka apna plan expert review karta hai (spec Phase 1 aur 2):** local model pehle apna plan likhta hai (goal, tools, tasks/subtasks, validations) aur `ask_expert` ko `draft_plan` me bhejta hai. Expert use mentor ki tarah dekhta hai (poora hai? sahi hai? behtar tool/command?) aur `decision` deta hai: APPROVE / CORRECT / EXPAND / REJECT, saath me `why` (kya badla, kaunsa reusable pattern, kaunsi chhoti skills yaad rakhni hain). `draft_plan` `expert.asked` trace me dikhta hai. Draft ke saath jawab cache nahi hota.
3. Expert JSON plan deta hai: steps, exact commands, har step ke `tools` (kaunse tools lagenge), verify commands.
3b. **Escalation package (fail hone par):** expert ko vague sawal nahi jaata. Plugin khud bhejta hai: goal, current task (fail hua step id + goal + command), tools used, skill used, chalaye gaye commands ki list (ok/FAILED), latest log, errors, attempts aur assumptions.
4. Local har step **khud** shell tool se chalata hai aur verify karta hai. Plan ko **hu-ba-hu** follow karna hai: agar local plan me na diya hua command chalaye, to plugin use agle step ka naam aur command batata hai (`plan.deviated` trace event, ek turn me max 3 baar).
4b. Plan me koi step fail ho to expert ko wapas **"kya kya chalaya, kya fail hua, asli output"** apne-aap jaata hai (`<tried>`). Expert jawab me `diagnosis` deta hai (kaun sa command galat tha, kyun, kya chalana hai) aur plan ka pehla step wahi sudhra hua command hota hai. Local ko plan me ye "What went wrong" line sabse upar dikhti hai.
4c. **User jab pichhle jawab par sawal uthaye** ("galat hai", "5 version hai", ya wahi sawal dobara): plugin pichhle turn ke steps yaad rakhta hai. Naye message par local ko reminder milta hai ki "pehle tumne ye chalaya tha; agar user galat bol raha hai to wahi dohrao mat, `ask_expert` se alag, zyada poora tareeka lo". Expert ko plugin khud bhejta hai: pichhle turn me kya chala (`<previous_attempt>`) aur user ne ab kya kaha (`<user_request>`). Expert ko rule hai ki dispute par pehla tareeka adhura maane aur alag tareeka de (jaise installed cheezon ke liye registry + package manager + folders, sirf ek command nahi). Trace me `expert.asked` ke `follows_earlier_turn` se dikhta hai.
4d. **Expert aur review ko poori chat milti hai:** `ask_expert` aur review dono ke saath plugin session ki saari baatcheet ek compact transcript me bhejta hai (`<conversation>`): `USER:` user ke messages, `ASSISTANT:` local model ke jawab, `TOOL`/`RESULT:` kya chalaya aur kya mila (secrets/home path hata kar). Lambi ho to sabse purani lines hat jaati hain (max ~14,000 characters, "N earlier lines omitted" likha aata hai). Isse expert samajhta hai ki user ko kya chahiye, kya ho chuka aur kya galat gaya, aur review model ke **aakhri jawab** ko asli output se match kar paata hai (jhoothi "ho gaya" pakadne ke liye). Transcript session ke stored messages se aata hai (`session.context`), trace me `expert.asked` ke `conversation` aur `conversation_chars` me dikhta hai.
4e. **User ka "satisfied nahi hoon" plugin khud pakadta hai** (chhota model ye khud nahi samajhta aur apne jawab par ziddi rehta hai). Naya message turn shuru hote hi session ke purane messages se milaya jaata hai: (a) wahi sawal dobara (pichhle 3 user messages se ~60% same shabd, doosre shabdon ke saath bhi), ya (b) usme "nahi / galat / wrong / dobara / again / still" jaisa dispute. Aisa ho to local ko saaf reminder milta hai: "user ne pehle ye poochha tha, tumne ye jawab diya, ab user ye keh raha hai; wo satisfied nahi hai; jawab ka bachav ya dohrana mat, `ask_expert` se alag, zyada poora tareeka lo". Ye text-only jawab par bhi chalta hai (command chalna zaroori nahi). Trace me `user.unsatisfied` event (`kind`: repeat/dispute).
4f. **Jawab dene se pehle local khud review karta hai:** local ke rule me hai ki final jawab user ko dene se pehle dekho: kya ye asli output par tika hai, kya user ka sab kaam hua, kya galat ho sakta hai. Pakka na ho to pehle `ask_expert` karo: draft jawab `context` me daalo aur poocho "kya ye sahi aur poora hai?". Expert `summary` me verdict, `diagnosis` me sahi baatein deta hai (steps khaali bhi ho sakte hain), local use sudhar kar tab user ko jawab deta hai. **Seema:** opencode ke plugin hooks me final message ko user tak jaane se rokne wala hook nahi hai, isliye ye review model ke apne turn ke andar (jawab likhne se pehle) hota hai, plugin use zabardasti nahi rok sakta.
4g. **Khaali jawab ka ilaaj:** chhota model kabhi aisa tool call likhta hai jo hai hi nahi (jaise kisi skill ka naam), aur Ollama use chup-chap fenk deta hai, to user ko kuch nahi milta. Isliye (a) learned skills ko opencode ki skill list me register nahi kiya jaata (wahan naam dikhne par model unhe tool samajh leta tha); plugin matching skill khud context me deta hai. (b) Turn khatam hone par agar model ka jawab khaali ho (na text, na tool call) aur koi step na chala ho, to plugin use "tumhara jawab khaali tha, skill ka naam tool nahi hota, apne asli tools (shell, ask_expert, read, write) se jawab do" message bhejta hai (max 2 baar, `reply.empty` trace event).
5. Koi step 2 baar fail ho → reminder: "ask_expert ko plan_id + failed_step ke saath dobara poochho".
5a. **Kaam ko subtasks me todna, ek-ek karke karwana, aur "ho gaya" sabit karwana:**
   - Expert ko prompt me kaha gaya hai ki pehle samjho user ko asal me kya chahiye, use chhote subtasks (steps) me todo, har step ka `verify` command do, aur aakhri step poore goal ko check kare (sirf pichhla command nahi).
   - Agar expert ke paas koi zaroori jaankari nahi hai (jaise latest version, package ka naam), to wo guess nahi karta: bina steps ke `research` list deta hai ("ye dhoondho"). Local model web search/fetch tool se (ya files padh kar) wo jaankari nikaalta hai aur `ask_expert` ko `plan_id` + `context` me findings ke saath dobara bulata hai. Yani planning me samajh na aaye to bhi expert se madad.
   - Plugin plan ke har step ka **board** rakhta hai, sirf un commands se jo sach me chale: `pending` (chala nahi), `failed`, `unverified` (command chala par verify nahi), `done` (command chala aur uska verify pass hua). Model ke "ho gaya" bolne se kuch nahi hota.
   - Model board adhura chhod kar ruke to plugin use pehle khuli step par wapas bhejta hai (max 4 baar, `plan.drive` trace event). Failed step par `ask_expert` (plan_id + failed_step) bulane ko kehta hai.
   - Final review me expert ko ye board bhi dikhta hai, isliye adhure plan par `success` nahi milta.
   - Limit: web search plugin khud nahi chalata; wo local model ka tool hai (agar us session me available ho).
5c. **Admin rights wale kaam, user ki permission se (Windows):**
   - Expert aise step ko `"admin": true` likhta hai (machine-level PATH/variable, all-users install). Local model use `shell` se nahi, `run_as_admin` tool se chalata hai.
   - `run_as_admin` pehle opencode ka permission prompt dikhata hai (command aur reason ke saath, action `run_as_admin`). Tum "reject" karo to kuch nahi chalta. Tum allow karo tab Windows ka apna UAC prompt aata hai; wo bhi refuse ho sakta hai. Do baar poochne ka matlab ye hai ki bina tumhari marzi ke admin kaam nahi hota.
   - Chalne se pehle plugin Machine aur User PATH ka backup (`machine-path-backup.txt`, `user-path-backup.txt`) temp folder me rakhta hai. Command ke baad PATH khali ya aadhe se chhota nikle to backup khud wapas daal deta hai.
   - Safety: `shell` tool se PATH save karna (`SetEnvironmentVariable('Path'...)`, `setx PATH`, registry) block hai (`command.blocked`). Wo sirf `run_as_admin` se hota hai. Ek hi command 3 baar chale to `loop.detected` reminder aata hai.
   - Sirf Windows par. Baaki OS par model user ko command bata deta hai.
5b. **Local khud apna kaam check karta hai (ek baar):** jis turn me koi step chala, usme turn khatam hone se pehle plugin local model ko ek message bhejta hai: "jo user ne manga tha uski har cheez dekho; kuch adhura ya sirf check/plan kiya ho to ab karo (commands na pata ho to `ask_expert`), real output se verify karo; sab ho gaya ho to ek line me batao". Isse "check kiya aur chhod diya" wali galti sudharti hai. Isme extra expert call nahi lagti, sirf local model ka ek aur round (`selfcheck.requested` trace event).
6. Turn khatam: expert poora kaam review karta hai (6.1). Phir jo steps pass hue, unse skill banti hai, jaise `python-install-win32`, aur review ke lessons usme jud jaate hain.
7. Config ho to user se poocha jaata hai ki kaam kaisa raha (6.2).
8. Agli baar same kaam: skill inject hoti hai, local seedha karta hai, **expert ko 0 calls**.
9. **Skill chalne ke baad bhi review:** jis turn me learned skill di gayi, review prompt me wo skill (`<skill_used>`) bhi jaati hai. Skill fail hui ya expert ki madad lagi to expert use sudhar kar ya chhoti skills me todkar (same naam se improved, ya naye naam se split) wapas deta hai, aur `lessons` me likhta hai ki skill me kya galat tha. Ek task se ab 12 tak micro-skills ban sakti hain.

### 6.1 Expert ka feedback (review)

Local ne expert ke steps chalaye, jaise tests likhe aur chalaye ya kuch install kiya. Turn khatam hone par plugin expert ko
dikhata hai: task kya tha, expert ne kya plan diya, local ne kaunse commands chalaye aur unka asli output (pass/fail).
Expert JSON me jawab deta hai:

- **verdict:** `success` (kaam hua aur verify hua) / `partial` (aadha hua, ya verify nahi hua) / `failed`
- **lessons:** agli baar ke liye 5 tak chhoti, pakki baatein, jaise "winget ke baad `py --version` se check karo"

Iska asar:
- Verdict hi decide karta hai ki turn safal tha ya nahi. Exit codes ka andaza sirf tab chalta hai jab review nahi hua.
- Nayi skill sirf `success` verdict par banti hai. `partial` (kuch hua par kisi ne verify nahi kiya) aur `failed` par nahi. Jo skill use hui thi, uska loss count hota hai.
- Lessons skill ke `SKILL.md` me **## Lessons** section me jud jaate hain, to agli baar local model unhe padhta hai.

| `review` | Kab review hota hai | Kharcha |
|---|---|---|
| `off` | Kabhi nahi | 0 |
| `consulted` | Jab turn me expert se poocha gaya, kaam delegate hua, **ya koi step fail hua** (local ne akele kiya ho tab bhi). Review ka `reason` batata hai ki approach kyun fail hui (`hybrid report` / dashboard me dikhta hai) | Har aise turn par 1 extra call |
| `always` (default) | **Har turn**, chahe sirf sawal-jawab ho, koi step na chala ho, ya sab sahi dikh raha ho | Har turn par 1 call |

**Review kya dekhta hai:** user ne kya manga, local ne user ko kya bataya, aur kya wo user ki request ko poora karta hai. Kuch badalne wali request ("Java 17 set karo", install, configure) me `success` tab hi hai jab asli output dikhaye ki badlav lag gaya (jaise naya value wapas padh kar). Sirf check ya sirf "kaise karte hain" explain karna success nahi. Java 17 set karo bola aur koi path set hi nahi hua, to verdict `failed`.

**Adhura ho to (auto-continue, ek baar):** verdict `success` na ho to turn wahi khatam nahi hota. Plugin local ko message bhejta hai: "expert ke hisaab se kaam adhura hai: <reason>; ye karo: <lessons>; `ask_expert` se exact commands lo, chalao, asli output dekho, phir user ko batao kya hua." Uske baad review dobara hota hai aur turn khatam. Trace me `review.continue` event. (Max 1 round; `review: "off"` ya `"consulted"` se kharcha kam kar sakte ho.)

Review ke dauran session idle hone se pehle expert ke jawab ka wait karta hai, isliye turn thoda der se khatam hota hai.

### 6.2 Insaan ka feedback (configurable)

User batata hai ki kaam kitna safal raha: **good / partial / bad**, chaho to ek note ke saath.

| `human_feedback` | Kya hota hai |
|---|---|
| `off` | Feedback band, `/hybrid-feedback` bhi kaam nahi karta |
| `manual` (default) | Sirf jab aap khud `/hybrid-feedback` likho |
| `learned` | Jis turn me skill bani, update hui ya use hui, uske baad model aapse question dialog me poochta hai: Worked / Partly / Failed |
| `always` | Har us turn ke baad poochta hai jisme expert, delegate ya skill ne madad ki |

Kabhi bhi khud rating do (session ke last turn par lagti hai):

```
/hybrid-feedback good
/hybrid-feedback partial tests pass hue par lint fail hai
/hybrid-feedback bad python 3.12 install hua, 3.13 chahiye tha
```

Rating ka skill par asar:
- `bad` jo `good` se zyada ho: skill **retired** ho jaati hai. Nayi skill (kabhi reuse nahi hui) ek hi `bad` se retire ho jaati hai.
- 2 `good` aur 0 `bad`: candidate skill **trusted** ban jaati hai.
- Retired skill ko baad me `good` zyada milein to woh wapas candidate ban jaati hai.
- Note: `good` ke saath likha note **Lessons** me jaata hai. `partial`/`bad` ka note **Pitfalls** me.

`bun dev run` (bina TUI) me question dialog nahi khulta, isliye wahan `manual` hi rakho.

---

## 7. Tracing aur dashboard (sab kuch dekhna)

### Tracing on karo, teen tareeke

```bash
# 1. Run parameter (sabse aasaan). Iske saath private server chalta hai taaki setting server tak pahunche
bun dev --hybrid-trace=full
bun dev run --hybrid-trace=full "python install karo"

# 2. Env variable (--standalone ke saath)
OPENCODE_HYBRID_TRACE=full bun dev --standalone
```

```
# 3. Chalte session me (TUI ke andar)
/hybrid-trace full        # ya basic / off
/hybrid-trace             # abhi ka level dikhata hai
```

| Level | Kya save hota hai |
|---|---|
| `off` | Kuch nahi (default) |
| `basic` | Saare events, timings, pass/fail, aur text ke sirf ~200 char preview |
| `full` | Poore sawal, expert ke jawab, command outputs (aakhri lines), skill diffs |

Dono levels me secrets (API keys, tokens, passwords, emails) aur home path save hone se **pehle** hata diye jaate hain.

### Kaun sa event kab log hota hai

| Log | Events |
|---|---|
| Planning | `expert.asked` (ab `draft_plan` bhi: local model ka apna plan), `expert.answered` (decision, steps, tools) |
| Review | `expert.reviewed`, `review.continue`, `review.infeasible` |
| Tool / Command / Execution | `step.executed`, `command.blocked`, `admin.requested`, `admin.finished` |
| Validation | `validation.checked` (jab koi command plan step ka `verify` ho: step, ok, expect) |
| Error | `error.logged` (har fail hua step: tool, exit code, pehli error line) |
| Recovery | `trigger.fired`, `plan.deviated`, `plan.drive`, `loop.detected`, `selfcheck.requested` |
| Learning / Skill | `skill.created`, `skill.merged`, `skill.lifecycle`, `human.feedback` |

### Dekho

```bash
bun dev hybrid report                  # latest turn ki timeline + KPIs, terminal me
bun dev hybrid report --turns 3        # last 3 turns
bun dev hybrid report -s <sessionID>   # koi khaas session

bun dev hybrid dashboard               # HTML dashboard bana ke browser me kholta hai
bun dev hybrid dashboard --no-open --out ./hybrid.html
```

Dashboard ke tabs:
- **Overview:** success rate, consults/turn, skill hit rate, delegate rate, aur din-wise "kisne handle kiya" (local / skill / expert-advice / delegate)
- **Turns:** har turn ki timeline: USER → PLUGIN → LOCAL → EXPERT → SKILL. Kisi bhi line par click karke poora data dekho
- **Expert Q&A:** local ne kya poocha, expert ne kya plan diya
- **Local performance:** kaunse steps fail hue, kahan atka (triggers), kya delegate hua
- **Feedback:** expert ke verdicts aur lessons, aur user ki ratings aur notes, har turn ke liye
- **Skills:** kaunsi skill kab bani, kis turn se, version history aur counters

---

## 8. Files kahan hain

`<data>` = OpenCode ka data folder, aam taur par `~/.local/share/opencode`. Exact path `bun dev debug paths` se dekh lo.

| Cheez | Path |
|---|---|
| Trace files (har session ki ek) | `<data>/hybrid/traces/<sessionID>.jsonl` |
| Learned skills | `<data>/hybrid/skills/<skill>/SKILL.md` (model ke liye) + `hybrid.json` (counters) |
| Dashboard | `<data>/hybrid/dashboard.html` |

**Learned skill ki lifecycle:**
- `candidate`: nayi bani hai
- `trusted`: 3+ baar local ne bina expert ke safal kiya (≥80%), ya user ne 2 baar `good` diya aur `bad` ek bhi nahi
- `retired`: baar-baar fail hui ya user ne `bad` diya (section 6.2), ab use nahi hoti
- `executor: expert`: local isse 2 baar delegate karne ke baad bhi nahi kar paaya, ab seedha delegate karne ka reminder milega

Kisi skill ko sudharna ho to uska `SKILL.md` edit karo. Hatana ho to uska folder delete kar do.

---

## 9. Problem aaye to

| Problem | Kya karo |
|---|---|
| `ask_expert` tool dikh hi nahi raha | `experimental.hybrid_advisor: true` (ya `OPENCODE_FLAGS=hybrid_advisor`) aur `experimental.hybrid.expert` dono set karo. Phir server restart karo (`bun dev service restart`, ya `--standalone` use karo) |
| "No expert model is configured" | `experimental.hybrid.expert` set nahi hai |
| "The expert model ... failed" | API key / login check karo (`bun dev auth list`), aur model ka naam `bun dev models` se match karo |
| Local model `ollama/...` list me nahi | `ollama list` chal raha hai? Alag host/port ho to `providers.ollama.settings.baseURL` set karo |
| Local tool calls galat karta hai | Tool-calling wala model lo (Qwen3-Coder), aur `num_ctx` badhao |
| Context bhar jaata hai | `num_ctx` 64k karo. (Chhote window ka poora handling plan ke section 9 me hai, abhi baaki hai) |
| `--hybrid-trace` ke baad bhi trace nahi | Background service env nahi padhta, isliye session ke andar `/hybrid-trace full` use karo. `--server` ke saath parameter kaam nahi karta |
| Dashboard khaali hai | Pehle tracing on karke ek-do turn chalao. Trace folder `bun dev hybrid report` ki pehli line me dikhta hai |
| Expert budget khatam | `max_consults_per_turn` / `max_consults_per_session` badhao |

---

## 10. Developers ke liye

```bash
# Tests (hamesha package folder se, root se nahi)
cd packages/core && bun run script/test.ts test/plugin/hybrid.test.ts test/flag.test.ts
cd packages/cli  && bun test --timeout 30000 test/hybrid.test.ts

# Typecheck
cd packages/core && bun typecheck
cd packages/cli  && bun typecheck
```

| Code | Kya hai |
|---|---|
| `packages/core/src/plugin/hybrid.ts` | Plugin: `ask_expert` tool, hooks (prompt / context / tool / idle), `/hybrid-trace` |
| `packages/core/src/plugin/hybrid/expert.ts` + `expert.txt` | Expert prompt, JSON plan parse, redaction |
| `packages/core/src/plugin/hybrid/local.txt` | Local model ke rules |
| `packages/core/src/plugin/hybrid/learned.ts` | Skill banana, merge, lifecycle, matching |
| `packages/core/src/plugin/hybrid/trace.ts` | JSONL trace writer |
| `packages/cli/src/hybrid/*` | `hybrid report` / `hybrid dashboard` |
| `packages/schema/src/config/{flag,experimental}.ts` | Flag + `experimental.hybrid` config |
