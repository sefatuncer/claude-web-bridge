# claude-web-bridge

AI coding agents are bad at the web you actually use. Claude Code, Codex or Gemini CLI ask for a page and get a 403, a Cloudflare check, an empty JavaScript shell, or only the abstract of a paper. You can open all of those in your browser in a second.

This small MCP server closes that gap. It runs on your machine and opens pages in a separate Chrome window. The agent gets clean Markdown back, or a PDF saved to disk.

I built it for academic writing in medicine and engineering: reading papers, getting PDFs, checking journal metrics such as JCR quartiles, reading author guidelines. It works for any page that's hard to reach, though.

## How it works

- It tries plain HTTP first. If that is blocked, nearly empty or paywalled, it switches to the browser.
- The browser is your installed Chrome (or Edge) with its own profile, so your everyday profile isn't touched. Every agent on the machine shares that one window. It stays minimized and out of your way, and closes by itself once no agent has used it for two minutes, or when the last agent session ends. The next call starts it again in a few seconds.
- If that profile is stuck, held by a bridge window that hangs or takes minutes to close, the bridge starts a second browser (Edge when the main one is Chrome) with a profile of its own on the same port, so agents can go on. Logins made in the main profile are not there. `web_status` shows which browser is running.
- Automatic bot checks take a few seconds: the window shows briefly, then hides again. When a site wants a click ("Verify you are human"), the window comes to the front and waits for you. Click once, and the agent carries on by itself. The bridge never clicks or solves these checks for you.
- Visits to one site are spaced out, also when several agent sessions run at once, and further apart for half an hour after the site shows a bot check. A site that restricts access outright is left alone for an hour.
- Cookie banners get the site's own "Reject all" button.
- Old sites laid out in nested tables come back as plain text, not raw HTML.
- You don't need a subscription. For a paywalled paper you still get its abstract and details, and a legal open copy whenever one exists. Abstracts and copies come from Crossref, OpenAlex, Semantic Scholar, Europe PMC, OpenAIRE and DOAJ, through anonymous requests. A university login just opens more full texts.
- Every downloaded PDF is checked to make sure it really is a PDF, not a login page.
- If you close the bridge window in the middle of a call, the call starts the browser again and carries on.
- A site that refuses the first visit (Wiley and SAGE answer 403 until their script has seen the browser) is loaded a second time. A dropped connection is retried once. Anything else comes back with a plain note on what it means and what to try: a sign-in, another source, an archived copy.
- When a site wants a login, the agent first tries with the session you already have. If that does not reach it, it tells you in the chat and goes on with open sources; it does not open the window unasked. Say "let's connect" and the window comes to the front, you sign in yourself, and the agent carries on as soon as you are in. This also covers library remote access such as EZproxy, OpenAthens and VETİS (used by many Turkish universities). After that it can also upload files to that site for you (a Zenodo deposit, a submission system) and fill in the form; it asks you before the final Publish or Submit.

## Install

You need Node.js 22.22+ or 24.15+, and Chrome or Edge. So far I've only tested it on Windows, but it should run on macOS and Linux too.

```
git clone https://github.com/sefatuncer/claude-web-bridge.git
cd claude-web-bridge
npm install
```

Then register it with your agent, using the absolute path to `src/server.js`.

Claude Code:

```
claude mcp add web-bridge -s user -- node /path/to/claude-web-bridge/src/server.js
```

Codex CLI:

```
codex mcp add web-bridge -- node /path/to/claude-web-bridge/src/server.js
```

Gemini CLI, in `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "web-bridge": {
      "command": "node",
      "args": ["/path/to/claude-web-bridge/src/server.js"],
      "timeout": 300000,
      "trust": true
    }
  }
}
```

Claude Desktop, in `claude_desktop_config.json` (Settings, Developer, Edit Config), then restart the app:

```json
{
  "mcpServers": {
    "web-bridge": {
      "command": "node",
      "args": ["/path/to/claude-web-bridge/src/server.js"]
    }
  }
}
```

To update later: `npm run update`. It pulls from GitHub, reinstalls the dependencies when they changed, and refreshes the skill copies in `~/.claude/skills/` and `~/.codex/skills/`. Agent sessions that are already running keep the old code until they restart.

Copying `skill/web-bridge` into `~/.claude/skills/` (or `~/.codex/skills/`) is optional, but worth it. The skill tells the agent which tool fits which job, and how to report journal metrics without mixing up sources: a SCImago quartile is not a JCR quartile.

## First run

The first time a page needs the browser, Chrome starts minimized. If you have a university login, open the window once and sign in to your library or publisher, or ask the agent to call `web_open`. A window you are working in stays open for up to 15 minutes. Your cookies stay in the bridge profile, also after the browser closes.

## Tools

| Tool | What it does |
|---|---|
| `web_read` | Turns a page or DOI into Markdown, with citation metadata. `find: "impact factor\|quartile"` returns just the passages you need. API answers (JSON, XML) come back as they are. |
| `paper_info` | Gets a paper's metadata (checked against Crossref), abstract and keywords, even when it's paywalled, plus any legal open copies. |
| `web_download` | Downloads one paper PDF from a DOI, landing page or direct link. If the publisher copy is locked, it falls back to a legal open copy (arXiv, PubMed Central, Europe PMC, university repositories via OpenAIRE, open-access journals via DOAJ) and tells you which version you got. With `expect: "any"` it saves other files too (datasets, archives, images, spreadsheets); a link that ends in such a file type gets this by default. A large file is waited for as long as data keeps arriving (up to 60 minutes); the download stops only after 2 minutes without new data. |
| `journal_calls` | Finds and reads a journal's special issues and calls for papers, with deadlines. Knows Elsevier, Springer, MDPI and Frontiers, and follows the link on the journal page for the rest. |
| `journal_metrics` | Starts with one line that says which Web of Science index the journal is in and its JCR quartile. Collects free journal metrics: Web of Science index, the JIF, category and JIF percentile from wos-journal.info (an independent site that republishes JCR figures) with the quartile that follows from it, the impact factor and JCR quartile the publisher prints, and OpenAlex citation stats. |
| `journal_guide` | Finds and reads a journal's Guide for Authors. Knows Elsevier, Springer, MDPI, Taylor & Francis, Wiley, SAGE, Frontiers, OUP and DergiPark, and finds the rest through the journal page or a recent article. |
| `web_open` | Brings the window to the front so you can log in or click a check. With `wait_seconds` it returns as soon as you are through. |
| `web_snapshot`, `web_click`, `web_type` | Let the agent use interactive sites such as JCR, Web of Science or Scopus once you are signed in, and fill in forms: text, drop-downs, check boxes. |
| `web_upload` | Puts local files into a page's upload field (Figshare, OSF Preprints, a submission system, or Zenodo and OSF without a token). Files of any size: above 45 MB the browser gets the file by its path instead of a copy. Key and credential files are refused. |
| `zenodo_deposit` | Creates a Zenodo record through the official API with your token: uploads the files, sets the metadata, publishes it with a DOI when asked. Also lists your deposits, continues and deletes drafts, edits a published record's metadata and publishes new versions. `sandbox: true` uses sandbox.zenodo.org. |
| `osf_project` | Creates or updates an OSF project or component through the API: title, description, tags, license, files into OSF Storage, public or private, a DOI. |
| `osf_register` | Lists the questions of an OSF registration template, saves a draft registration with your answers and files (from a project, or on its own), and submits it (immediately or under an embargo). |
| `ask_ai` | Asks ChatGPT (through the Codex CLI and your ChatGPT plan, highest reasoning, live web search) or Gemini (through the Gemini API and your key, newest Pro model, Google Search with sources) a question, with a paper PDF, figures or a draft attached, and waits for the answer. `pages: "3-6"` sends only those PDF pages, which saves the plan's allowance (the Free plan's runs out quickly). |
| `ask_chatgpt_web` | Off unless you turn it on (`WEB_BRIDGE_CHATGPT_WEB=1`). Asks ChatGPT on chatgpt.com in the bridge browser, signed in with your account and with the Thinking mode on, and returns the answer as Markdown. The text of PDFs (or of chosen pages) goes into the message; up to 3 images are attached. **OpenAI's terms forbid automated use of the chat page and your account can be suspended for it; turning this on is your decision.** |
| `ai_image` | Generates or edits an image with Gemini's image model and saves it to disk. |
| `web_status` | Shows whether Chrome is running, where files go, and recent download counts. |

## Settings

All optional, as environment variables:

| Variable | Default |
|---|---|
| `WEB_BRIDGE_DOWNLOAD_DIR` | `~/Downloads/web-bridge` |
| `WEB_BRIDGE_HUMAN_WAIT` | `60`: seconds to wait for your click on a "Verify you are human" box. `0` turns the wait off. |
| `WEB_BRIDGE_IDLE_CLOSE` | `120`: seconds without use by any agent after which the browser closes; it also closes when the last agent session ends. A window in front of you stays up to 15 minutes, and so does a page the agent is filling in or uploading to. `0` keeps the browser open. |
| `WEB_BRIDGE_SOUND` | off: the bridge browser is muted, so a video that starts by itself is not heard. `1` turns the sound on. |
| `GEMINI_API_KEY` | none. Your Gemini API key (https://aistudio.google.com/apikey), for `ask_ai` and `ai_image`. On Windows a user environment variable is enough. |
| `ZENODO_TOKEN`, `ZENODO_SANDBOX_TOKEN` | none. A Zenodo personal access token (https://zenodo.org/account/settings/applications/tokens/new/, scopes `deposit:write` and `deposit:actions`), for `zenodo_deposit`; the sandbox one is made on sandbox.zenodo.org. |
| `OSF_TOKEN` | none. An OSF personal access token (https://osf.io/settings/tokens/, scope `osf.full_write`), for `osf_project` and `osf_register`. |
| `WEB_BRIDGE_CHATGPT_WEB` | off. `1` turns on `ask_chatgpt_web` (see the warning above). |
| `WEB_BRIDGE_CODEX` | auto-detected npm install of the Codex CLI. A path to `codex.js` or the `codex` program. |
| `WEB_BRIDGE_CHROME` | auto-detected Chrome or Edge |
| `WEB_BRIDGE_FALLBACK_BROWSER` | the other installed browser (Edge when the main one is Chrome), used only when the main profile is stuck. A path picks the browser, `0` turns it off. |
| `WEB_BRIDGE_CDP_PORT` | `9333` |
| `WEB_BRIDGE_HEADLESS` | off. Set `1` to hide the window; you then can't log in or click checks. |
| `WEB_BRIDGE_HOST_CAP`, `WEB_BRIDGE_TOTAL_CAP` | 20 per site and 60 in total, downloads per hour |

Pass them with `-e` in `claude mcp add`, `--env` in `codex mcp add`, or an `env` block for Gemini.

## Ground rules

This isn't a way around paywalls or anyone's terms. It reaches only what you can reach yourself, at the pace of a person reading.

- It blocks pirate libraries (Sci-Hub, LibGen, Anna's Archive, Z-Library), Google Scholar and SSRN in code. Localhost and private network addresses are blocked too.
- No proxy or mirror tricks. For papers that are not open, the skill points agents to legal open archives (CORE, BASE, PMC, CyberLeninka, J-STAGE, SciELO, DergiPark, YÖK theses, OSTI), and then to the author or the library.
- It downloads one paper per call, with an hourly cap. Most publisher licences forbid bulk downloading, and breaking that can get a whole university cut off.
- Plain HTTP requests say who they are (`claude-web-bridge` in the user agent). Nothing is disguised.
- The browser's debugging port listens only on 127.0.0.1. Still, any program on your machine can use it while the bridge Chrome is open. The bridge closes the browser two minutes after the agents are done, so the port is not left open.
- So that a university login survives that automatic close, session cookies are given a 7-day expiry in the bridge profile's own cookie store. The site can still end the session on its side.
- The agent never types a password and never clicks a bot check. What you type into a password or one-time-code field is not shown to it; `web_snapshot` only says whether the field is filled in. It uploads only files you name, and asks before a final Publish or Submit.
- ChatGPT and Gemini are reached only through their official routes (Codex CLI, Gemini API). The bridge does not type into or click on the chat pages of AI services: their terms forbid automated use, and accounts get closed for it. Questions and files you send that way go to OpenAI or Google.
- The Gemini key is read from `GEMINI_API_KEY`, sent only in a request header and never logged.
- The log (`bridge.log`, at most two 1 MB files) keeps only site and path, never query strings, cookies or page text. Saved pages are deleted after a week.

## Türkçe kısaca

Claude Code, Codex ve Gemini gibi ajanların açamadığı sayfaları bilgisayarınızdaki ayrı bir Chrome penceresinden açan küçük bir MCP sunucusu. Bunlar 403 dönen siteler, Cloudflare doğrulamaları, JavaScript ile dolan sayfalar ve kurum aboneliği gereken makaleler olabilir.

Abonelik gerekmez. Kapalı makalelerin özeti ve künyesi yine gelir; yasal açık kopyası varsa (arXiv, PMC, Europe PMC, OpenAIRE üzerinden kurumsal depolar, DOAJ dergileri) o indirilir. Açık kopya yoksa skill ajanı yasal arşivlere yönlendirir: CORE, BASE, CyberLeninka, J-STAGE, SciELO, DergiPark, YÖK Tez Merkezi. Dergilerin yazar kılavuzlarını, özel sayı ve makale çağrılarını, Web of Science indeksini ve JCR çeyreğini de bulup okur. Bir makale hakkında ChatGPT'ye (Codex CLI ve ChatGPT aboneliğinizle) ya da Gemini'ye (kendi API anahtarınızla) dosya ekleyerek soru sorabilir, Gemini ile görsel üretebilir. Sohbet sayfaları tarayıcıdan sürülmez, çünkü bu hizmetlerin kullanım koşullarına aykırıdır.

Web of Science, JCR, Scopus ya da bir yayıncı giriş istediğinde ajan önce kayıtlı oturumunuzla kendisi dener. Ulaşamazsa bunu sohbette bildirir ve açık kaynaklarla devam eder; pencereyi kendiliğinden açmaz. "Bağlanalım" dediğinizde pencere öne gelir, girişi siz yaparsınız, ajan giriş biter bitmez devam eder. Kütüphanenizin uzaktan erişimi (VETİS, EZproxy, OpenAthens) de böyle çalışır. Giriş yaptığınız siteye (Zenodo, OSF, dergi gönderim sistemi) ajan dosya yükleyebilir ve formu doldurabilir; son "Yayımla" ya da "Gönder" adımından önce size sorar. Tarayıcı son çağrıdan iki dakika sonra (form doldurma ya da yüklemeden sonra ve pencere önünüzdeyken 15 dakika) ve son ajan oturumu bitince kendiliğinden kapanır; girişleriniz profilde kalır.

Köprünün profili takılı kalırsa (pencere donar ya da dakikalarca kapanamazsa) köprü ikinci tarayıcıyı, Chrome kuruluysa Edge'i, kendi profiliyle açar ve ajanlar devam eder. Ana profildeki girişler orada yoktur. Pencere küçültülmüş durur. "İnsan olduğunuzu doğrulayın" kutusu çıkarsa pencere öne gelir ve tıklamanızı bekler; tıkladıktan sonra ajan kendisi devam eder. Çerez pencerelerinde "Tümünü reddet" seçilir. Kurulum yukarıdaki gibi: `npm install`, sonra `claude mcp add ...`. Korsan siteler, Google Scholar ve SSRN kapalıdır; makaleler tek tek indirilir.

## License

MIT
