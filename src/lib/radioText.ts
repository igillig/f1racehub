import { RadioCapture, RadioSegment } from "@/types/f1";

type Lang = "es" | "en";
type RadioText = Pick<
  RadioCapture,
  "transcript" | "transcriptEn" | "transcriptEs" | "transcriptSegments"
>;

export interface RadioTurn {
  speaker: RadioSegment["speaker"];
  text: string;
}

// Falls back to the verbatim transcript when the translation is missing.
export function radioCaption(
  radio: RadioText,
  language: Lang,
): string | undefined {
  const preferred = language === "en" ? radio.transcriptEn : radio.transcriptEs;
  return preferred || radio.transcript || undefined;
}

export function radioTurns(radio: RadioText, language: Lang): RadioTurn[] {
  const segments = radio.transcriptSegments;
  if (segments && segments.length > 1) {
    const turns = segments
      .map((seg) => ({
        speaker: seg.speaker,
        text: (language === "en" ? seg.en : seg.es) || seg.en || seg.es || "",
      }))
      .filter((turn) => turn.text);
    if (turns.length > 0) return turns;
  }

  const caption = radioCaption(radio, language);
  return caption ? [{ speaker: "unknown", text: caption }] : [];
}
