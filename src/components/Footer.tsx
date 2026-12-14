"use client";

import Link from "next/link";
import { useLanguage } from "@/contexts/LanguageContext";
import SupportModal from "./SupportModal";
import ContactModal from "./ContactModal";

function LinkedInGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={12}
      height={12}
      aria-hidden="true"
      className="shrink-0"
    >
      <rect width="24" height="24" rx="4" fill="#0A66C2" />
      <path
        fill="#fff"
        d="M7.1 9.6h-2.6V19h2.6V9.6ZM5.8 5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm13.7 8.6c0-2.6-1.4-4.2-3.6-4.2-1.3 0-2.2.7-2.6 1.4V9.6h-2.5V19h2.6v-4.9c0-1.3.5-2.2 1.7-2.2 1.1 0 1.6.8 1.6 2.2V19h2.8v-5.4Z"
      />
    </svg>
  );
}

export default function Footer() {
  const { t } = useLanguage();

  return (
    <footer className="w-full border-t border-zinc-800 bg-zinc-950 py-1.5 px-4 shrink-0">
      <div className="flex items-center justify-between gap-4 text-xs text-zinc-500">
        <span className="flex items-center gap-1.5 sm:gap-2 whitespace-nowrap overflow-hidden sm:flex-wrap">
          {t("footer.madeWith")} <span className="text-red-500">♥</span> by{" "}
          <a
            href="https://www.linkedin.com/in/ivangillig/"
            target="_blank"
            rel="noopener noreferrer"
            title="LinkedIn"
            className="inline-flex items-center gap-1 text-blue-400 hover:underline"
          >
            <LinkedInGlyph />
            Ivan Gillig
          </a>
          <span className="text-zinc-700">•</span>
          <SupportModal />
          {/* Mobile: contact, calendar and standings live in the drawer. */}
          <span className="hidden sm:contents">
            <span className="text-zinc-700">•</span>
            <ContactModal />
            <span className="text-zinc-700">•</span>
            <Link href="/calendario" className="hover:text-zinc-300">
              {t("drawer.calendar")}
            </Link>
            <span className="text-zinc-700">•</span>
            <Link href="/standings" className="hover:text-zinc-300">
              {t("drawer.standings")}
            </Link>
          </span>
          <span className="text-zinc-700">•</span>
          v2.0.0
        </span>
        <span className="hidden sm:block text-[10px] text-zinc-600 text-right">
          {t("footer.disclaimer")}
        </span>
      </div>
    </footer>
  );
}
