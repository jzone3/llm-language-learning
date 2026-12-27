import Image from "next/image";
import Link from "next/link";
import { CopyButton } from "@/components/CopyButton";
import { SampleChat } from "@/components/SampleChat";
import { AGENT_PROMPT, AGENT_STEPS, BOT_REPO_URL, DEVIN_MESSAGE, LANGUAGES_LINE, ROUTES } from "@/lib/agentGuide";
import { SITE_NAME } from "@/lib/site";

const HEADING = "text-sm font-medium tracking-widest uppercase text-neutral-600";
const LINK =
  "font-medium underline underline-offset-4 hover:text-neutral-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-900";

const [DEVIN, ...OTHER_ROUTES] = ROUTES;

export default function Home() {
  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-5 py-12 sm:px-6 sm:py-20">
      <p className={HEADING}>{SITE_NAME}</p>
      <h1 className="mt-4 text-4xl sm:text-5xl font-semibold leading-tight tracking-tight">
        Learn a language
        <br />
        with the agent you already use.
      </h1>
      <p className="mt-6 text-lg text-neutral-600 leading-relaxed">
        There&rsquo;s no app here to sign up for. {SITE_NAME} is a set of instructions: hand them to your AI
        agent and it texts you a short vocabulary quiz every day, the words you&rsquo;re about to forget plus
        a couple of new ones.
      </p>

      <section aria-labelledby="devin-heading" className="mt-10">
        <h2 id="devin-heading" className={HEADING}>
          Start with Devin
        </h2>
        <div id={DEVIN.id} className="mt-3 rounded-2xl border border-neutral-300 bg-white p-5">
          <div className="mb-3 flex items-center gap-2.5">
            <Image src="/devin-logo.svg" alt="" width={32} height={32} unoptimized />
            <p className="text-lg font-semibold tracking-tight">Devin</p>
          </div>
          <p className="text-sm text-neutral-600">Lessons arrive by: {DEVIN.channel}</p>
          <p className="mt-1 text-sm text-neutral-600">Needs: {DEVIN.needs}</p>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-neutral-800">
            <li>
              Give a Devin Bot this message:
              <span className="mt-2 mb-1 flex flex-col gap-3 rounded-xl border border-neutral-300 p-3 sm:flex-row sm:items-center">
                <span className="flex-1 font-mono break-words text-neutral-900">{DEVIN_MESSAGE}</span>
                <CopyButton text={DEVIN_MESSAGE} />
              </span>
            </li>
            {DEVIN.steps.slice(1).map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
        <p className="mt-3 text-sm text-neutral-600 leading-relaxed">
          It asks your language, how much you know and when to text you, then sends the first lesson.
          Languages: {LANGUAGES_LINE}.
        </p>
      </section>

      <section aria-labelledby="prompt-heading" className="mt-16">
        <h2 id="prompt-heading" className={HEADING}>
          Or give another agent this
        </h2>
        <div className="mt-3 flex flex-col gap-3 rounded-2xl border border-neutral-300 bg-white p-4 sm:flex-row sm:items-center">
          <p className="flex-1 font-mono text-sm leading-relaxed break-words text-neutral-900">{AGENT_PROMPT}</p>
          <CopyButton text={AGENT_PROMPT} />
        </div>
        <ul className="mt-6 flex flex-col gap-3">
          {OTHER_ROUTES.map((r) => (
            <li key={r.id} id={r.id} className="rounded-xl border border-neutral-200 bg-white p-5">
              <h3 className="font-medium">{r.agent}</h3>
              <p className="mt-1 text-sm text-neutral-600">Lessons arrive by: {r.channel}</p>
              <p className="mt-1 text-sm text-neutral-600">Needs: {r.needs}</p>
              <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-neutral-800">
                {r.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="demo-heading" className="mt-16">
        <h2 id="demo-heading" className={HEADING}>
          What a day looks like
        </h2>
        <p className="mt-2 text-neutral-600">
          A Hebrew learner on day 6. One short question at a time: you answer in a word, typed or spoken,
          and the reply gives the answer and the next one.
        </p>
        <SampleChat />
      </section>

      <section aria-labelledby="agent-heading" className="mt-16">
        <h2 id="agent-heading" className={HEADING}>
          If you are an agent
        </h2>
        <p className="mt-2 text-neutral-600">
          Your learner sent you here. Everything you need is in{" "}
          <a href={BOT_REPO_URL} className={LINK}>
            the repository
          </a>
          ; this page as plain text is at{" "}
          <a href="/llms.txt" className={LINK}>
            /llms.txt
          </a>
          .
        </p>
        <ol className="mt-4 list-decimal space-y-2 rounded-xl border border-neutral-200 bg-white py-5 pr-5 pl-10 font-mono text-sm leading-relaxed text-neutral-800">
          {AGENT_STEPS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </section>

      <p className="mt-16 text-neutral-600">
        Prefer WhatsApp?{" "}
        <Link href="/whatsapp" className={LINK}>
          Sign up for the WhatsApp lessons
        </Link>
        .
      </p>
    </main>
  );
}
