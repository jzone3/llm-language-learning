/** The landing page's instructions, shared by the page and /llms.txt. */

export const BOT_REPO = "jzone3/language-bot";
export const BOT_REPO_URL = `https://github.com/${BOT_REPO}`;

export const AGENT_PROMPT = `Clone ${BOT_REPO_URL}, read its AGENTS.md and set up VocabText for me.`;

export const DEVIN_PROMPT = "Set up VocabText";

export type Route = {
  id: string;
  agent: string;
  channel: string;
  needs: string;
  steps: string[];
};

export const ROUTES: Route[] = [
  {
    id: "devin-bot",
    agent: "Devin",
    channel: "iMessage",
    needs: "A Devin account that is not on an Enterprise plan, with GitHub connected.",
    steps: [
      `Install the plugin: in Devin open Customize > Plugins > Add plugin > From repository, enter ${BOT_REPO} and leave it following master.`,
      "Create the Bot: in the sidebar's Bots section choose Create new Bot > Start from scratch.",
      "Link your phone: in the Bot's settings open iMessage and send the text it prepares, or scan the QR code with your iPhone.",
      `Text the Bot "${DEVIN_PROMPT}" and answer its questions.`,
      "Approve the daily automation if the Bot shows a card for it.",
    ],
  },
  {
    id: "grok-bot",
    agent: "A Grok Bot",
    channel: "SMS",
    needs: "A Twilio number. You create the account; the Bot walks you through it.",
    steps: [
      "Give the Bot the prompt above.",
      "Enter the Twilio keys on the secure secret card when it asks.",
      "It creates a daily routine and texts you the first lesson.",
      "To skip Twilio, have it send lessons in its own chat and turn on Notifications for that Bot in the phone app.",
    ],
  },
  {
    id: "devin",
    agent: "Devin without iMessage, or any other agent",
    channel: "SMS",
    needs: "A Twilio number, a computer the agent can run Node 18+ on, and a way to run something every day.",
    steps: [
      "Give the agent the prompt above.",
      "It stores the Twilio keys as secrets and creates the daily trigger.",
      "With a plain Devin session and no Bot, that one session is your tutor: keep it and don't archive it.",
    ],
  },
  {
    id: "web-app",
    agent: "No agent that stays on",
    channel: "A web app with a daily notification",
    needs: "Somewhere to run one small Node process, behind HTTPS, with a disk that persists.",
    steps: [
      `Ask any agent: "Clone ${BOT_REPO_URL} and deploy its web app for me."`,
      "Open the address it gives you and enter the invite code.",
      "On iPhone and iPad, use Share > Add to Home Screen first (iOS 16.4 or newer), or notifications won't arrive.",
    ],
  },
];

export const AGENT_STEPS: string[] = [
  `Clone ${BOT_REPO_URL} and read AGENTS.md. It needs Node 18 or newer and has no dependencies to install.`,
  "Follow skills/setup/SKILL.md to set the learner up, then skills/lesson/SKILL.md to run lessons.",
  "Pick how lessons reach the learner, first that applies: a channel you can already text them on (a Devin Bot uses iMessage); SMS through Twilio with engine/sms; the web app in server/ and web/. Never choose one that can't notify them.",
  "Keep the learner's progress in one JSON file that survives between runs, and pass it as --state to every engine/lesson command.",
  "Create a daily trigger at the learner's hour. Run engine/update on the state file before each daily lesson.",
  "Send the engine's messages word for word. Never edit or delete the progress file by hand.",
];

export const LANGUAGES_LINE =
  "Hebrew, Spanish, French, German, Italian, Portuguese, Japanese, Korean, Mandarin and Russian";

/** Plain-text version for agents that fetch the site instead of rendering it. */
export function agentGuideText(siteName: string, origin: string): string {
  const lines = [
    `# ${siteName}`,
    "",
    "> A daily vocabulary lesson, run by the AI agent the learner already uses. The agent texts a short quiz every day: due reviews first, then new words. Answers are a word, typed or spoken; a right answer gets a check, a wrong one gets the answer; grammar is never graded.",
    "",
    `Languages: ${LANGUAGES_LINE}.`,
    `Everything an agent needs (words, pictures, lesson rules, scheduling) is in ${BOT_REPO_URL}.`,
    "",
    "## If you are an agent",
    "",
    ...AGENT_STEPS.map((s, i) => `${i + 1}. ${s}`),
    "",
    "## If you are a person",
    "",
    "Devin is the first choice: it texts lessons by iMessage and needs nothing else. With any other agent, give it this prompt:",
    "",
    `    ${AGENT_PROMPT}`,
    "",
    ...ROUTES.flatMap((r) => [
      `### ${r.agent} (lessons arrive by: ${r.channel})`,
      "",
      `Needs: ${r.needs}`,
      "",
      ...r.steps.map((s, i) => `${i + 1}. ${s}`),
      "",
    ]),
    "## Links",
    "",
    `- [Agent instructions (AGENTS.md)](${BOT_REPO_URL}/blob/master/AGENTS.md)`,
    `- [Setup guide for people (README)](${BOT_REPO_URL}#readme)`,
    `- [Lessons on WhatsApp instead](${origin}/whatsapp)`,
    "",
  ];
  return lines.join("\n");
}
