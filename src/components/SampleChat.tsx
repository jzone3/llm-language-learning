import Image from "next/image";
import { SITE_NAME } from "@/lib/site";

function Bubble({
  from,
  time,
  children,
}: {
  from: "them" | "you";
  time: string;
  children: React.ReactNode;
}) {
  const you = from === "you";
  return (
    <li className={`flex ${you ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[85%] rounded-2xl px-4 py-3 shadow-sm ${
          you ? "rounded-br-md bg-[#d9fdd3]" : "rounded-bl-md bg-white"
        }`}
      >
        <span className="sr-only">{you ? "You" : SITE_NAME}: </span>
        <div className="whitespace-pre-line text-[15px] leading-relaxed text-neutral-800">{children}</div>
        <p className="mt-1 text-right text-[11px] text-neutral-600">{time}</p>
      </div>
    </li>
  );
}

const WAVE = [5, 9, 14, 8, 16, 11, 6, 13, 18, 10, 7, 12, 15, 9, 5, 8, 12, 6];

/** A learner reply sent as a WhatsApp voice note; `said` is what they say. */
function VoiceNote({ said, length }: { said: string; length: string }) {
  return (
    <span className="flex items-center gap-2">
      <span className="sr-only">Voice note: {said}</span>
      <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6 shrink-0 fill-neutral-600">
        <path d="M8 5v14l11-7z" />
      </svg>
      <span aria-hidden="true" className="flex h-5 items-center gap-[2px]">
        {WAVE.map((h, i) => (
          <span key={i} className="w-[3px] rounded-full bg-neutral-500" style={{ height: h }} />
        ))}
      </span>
      <span aria-hidden="true" className="text-[11px] text-neutral-600">
        {length}
      </span>
    </span>
  );
}

/** Drawn rather than typed as an emoji, so it shows on devices without an emoji font. */
function Check() {
  return (
    <svg
      role="img"
      aria-label="Correct"
      viewBox="0 0 20 20"
      className="inline-block h-[1.15em] w-[1.15em] align-[-0.2em]"
    >
      <rect width="20" height="20" rx="4" fill="#16a34a" />
      <path d="M5 10.5l3.2 3.2L15 6.8" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Hebrew({ children }: { children: React.ReactNode }) {
  return (
    <span lang="he" dir="rtl" className="block text-left">
      {children}
    </span>
  );
}

/** The sample lesson shown on the landing pages; keep it in step with the real lesson messages. */
export function SampleChat() {
  return (
    <ol className="mt-6 flex flex-col gap-3 rounded-2xl border border-neutral-200 bg-[#efeae2] p-4 font-mono text-sm">
      <Bubble from="them" time="8:00 AM">
        5-day streak{"\n\n"}
        Guess the meaning:{"\n"}
        <Hebrew>שלום</Hebrew>
        shalom
      </Bubble>
      <Bubble from="you" time="8:04 AM">
        hi?
      </Bubble>
      <Bubble from="them" time="8:04 AM">
        <Check /> hello / peace
      </Bubble>
      <Bubble from="them" time="8:04 AM">
        <Image
          src="/word-images/sketch-v2/thank-you-844347e54f.jpg"
          alt="Pencil sketch for thank you"
          width={176}
          height={176}
          className="mb-2 rounded-lg"
        />
        The barista hands you your coffee.{"\n"}
        <Hebrew>___ רבה!</Hebrew>
        ___ raba!
      </Bubble>
      <Bubble from="you" time="8:05 AM">
        <VoiceNote said="toda" length="0:02" />
      </Bubble>
      <Bubble from="them" time="8:05 AM">
        <Check />
      </Bubble>
      <Bubble from="them" time="8:05 AM">
        <Image
          src="/word-images/sketch-v2/hello-2cf24dba5f.jpg"
          alt="Pencil sketch of a person waving hello at an open door"
          width={176}
          height={176}
          className="mb-2 rounded-lg"
        />
        And how do you say &quot;hello / peace&quot;?
      </Bubble>
      <Bubble from="you" time="8:05 AM">
        <VoiceNote said="shalom" length="0:02" />
      </Bubble>
      <Bubble from="them" time="8:05 AM">
        <Check />{"\n\n"}
        6-day streak — see you tomorrow!
      </Bubble>
    </ol>
  );
}
