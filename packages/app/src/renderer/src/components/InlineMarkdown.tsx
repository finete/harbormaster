import type { JSX } from "react";
import type { InlineToken } from "../lib/inbox-markdown";

/** `parseInline` tokens as React elements; links open in the browser. */
export function InlineMarkdown({
  tokens,
}: {
  tokens: InlineToken[];
}): JSX.Element {
  return (
    <>
      {tokens.map((token, index) => {
        const key = `${index}-${token.type}`;
        switch (token.type) {
          case "bold":
            return <strong key={key}>{token.text}</strong>;
          case "code":
            return (
              <code
                key={key}
                className="rounded bg-muted px-1 font-mono text-[12px]"
              >
                {token.text}
              </code>
            );
          case "link":
            return (
              <a
                key={key}
                href={token.href}
                className="text-foreground underline decoration-border underline-offset-2 hover:text-primary hover:decoration-primary"
                onClick={(event) => {
                  event.preventDefault();
                  void window.harbormaster.shell.openExternal(token.href);
                }}
              >
                {token.text}
              </a>
            );
          default:
            return <span key={key}>{token.text}</span>;
        }
      })}
    </>
  );
}
