/**
 * Renders pre-formatted ANSI markdown text.
 */

import React, { useMemo } from "react";
import { Text } from "ink";
import { renderMarkdown } from "../markdown.js";

interface MarkdownTextProps {
  children: string;
}

export function MarkdownText({ children }: MarkdownTextProps) {
  const rendered = useMemo(() => renderMarkdown(children), [children]);
  if (!rendered) return null;
  return <Text>{rendered}</Text>;
}
