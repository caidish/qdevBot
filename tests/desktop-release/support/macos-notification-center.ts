import { execFileSync } from "node:child_process";

const notificationElements = `
on qdevbotLabel(elementRef)
  tell application "System Events"
    set labelText to ""
    try
      set labelText to description of elementRef as text
    end try
    if labelText is "" then
      try
        set labelText to name of elementRef as text
      end try
    end if
    return labelText
  end tell
end qdevbotLabel

on qdevbotCandidate(elementRef)
  tell application "System Events"
    set branded to false
    set closeable to false
    set descendants to {elementRef}
    try
      set descendants to descendants & (entire contents of elementRef)
    end try
    repeat with childRef in descendants
      set childLabel to my qdevbotLabel(childRef)
      if childLabel contains "QDevBot" then set branded to true
      set childRole to ""
      try
        set childRole to role of childRef as text
      end try
      if childRole is "AXButton" and (childLabel contains "Close" or childLabel contains "Dismiss" or childLabel contains "Clear") then set closeable to true
    end repeat
    return branded and closeable
  end tell
end qdevbotCandidate

on qdevbotContains(parentRef, childRef)
  tell application "System Events"
    try
      repeat with descendantRef in entire contents of parentRef
        if descendantRef is childRef then return true
      end repeat
    end try
    return false
  end tell
end qdevbotContains

on qdevbotElements()
  tell application "System Events"
    if not (exists process "NotificationCenter") then return {}
    tell process "NotificationCenter"
      set candidates to {}
      repeat with elementRef in entire contents
        set elementRole to ""
        try
          set elementRole to role of elementRef as text
        end try
        if (elementRole is "AXGroup" or elementRole is "AXNotification") and my qdevbotCandidate(elementRef) then set end of candidates to elementRef
      end repeat
      set cards to {}
      repeat with candidateRef in candidates
        set containsNestedCandidate to false
        repeat with otherRef in candidates
          if otherRef is not candidateRef and my qdevbotContains(candidateRef, otherRef) then
            set containsNestedCandidate to true
            exit repeat
          end if
        end repeat
        if not containsNestedCandidate then set end of cards to candidateRef
      end repeat
      return cards
    end tell
  end tell
end qdevbotElements

on qdevbotCardLabel(elementRef)
  tell application "System Events"
    set labels to {}
    set descendants to {elementRef}
    try
      set descendants to descendants & (entire contents of elementRef)
    end try
    repeat with childRef in descendants
      set childLabel to my qdevbotLabel(childRef)
      if childLabel is not "" and childLabel does not contain "Close" and childLabel does not contain "Dismiss" then set end of labels to childLabel
    end repeat
    set AppleScript's text item delimiters to ASCII character 29
    return labels as text
  end tell
end qdevbotCardLabel
`;

function run(script: string, args: string[] = []): string {
  return execFileSync("/usr/bin/osascript", ["-e", script, ...args], {
    encoding: "utf8",
    timeout: 20_000,
  }).trim();
}

export type QdevbotNotificationCard = {
  identity: string;
  label: string;
};

export function readQdevbotNotificationCards(): QdevbotNotificationCard[] {
  const script = `${notificationElements}
on run
  set rows to {}
  set cardIndex to 0
  repeat with elementRef in qdevbotElements()
    set cardIndex to cardIndex + 1
    set end of rows to ((cardIndex as text) & (ASCII character 29) & qdevbotCardLabel(elementRef))
  end repeat
  set AppleScript's text item delimiters to ASCII character 30
  return rows as text
end run
`;
  const output = run(script);
  if (!output) return [];
  return output.split(String.fromCharCode(30)).map((row) => {
    const separator = row.indexOf(String.fromCharCode(29));
    if (separator <= 0) throw new Error("NotificationCenter returned an invalid QDevBot card identity row");
    const index = Number(row.slice(0, separator));
    const label = row.slice(separator + 1).trim();
    if (!Number.isInteger(index) || index < 1 || !label) throw new Error("NotificationCenter returned an incomplete QDevBot card");
    return { identity: `notification-center-card-${index}`, label };
  });
}

export function readQdevbotNotificationLabels(): string[] {
  return readQdevbotNotificationCards().map((card) => card.label);
}

export async function clearQdevbotNotifications(timeoutMs = 15_000): Promise<void> {
  const script = `${notificationElements}
on run
  repeat with elementRef in qdevbotElements()
    try
      repeat with childRef in entire contents of elementRef
        set childLabel to my qdevbotLabel(childRef)
        if childLabel contains "Close" or childLabel contains "Dismiss" or childLabel contains "Clear" then
          try
            perform action "AXPress" of childRef
          on error
            click childRef
          end try
          exit repeat
        end if
      end repeat
    end try
  end repeat
end run
`;
  run(script);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readQdevbotNotificationLabels().length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Could not clear the QDevBot notification baseline; ${readQdevbotNotificationLabels().length} label(s) remain`);
}

export async function waitForQdevbotNotification(
  predicate: (labels: string[]) => boolean,
  timeoutMs = 30_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let labels: string[] = [];
  do {
    labels = readQdevbotNotificationLabels();
    if (predicate(labels)) return labels;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for a QDevBot native notification; observed ${labels.length} QDevBot label(s)`);
}

export async function waitForQdevbotNotificationCards(
  predicate: (cards: QdevbotNotificationCard[]) => boolean,
  timeoutMs = 30_000,
): Promise<QdevbotNotificationCard[]> {
  const deadline = Date.now() + timeoutMs;
  let cards: QdevbotNotificationCard[] = [];
  do {
    cards = readQdevbotNotificationCards();
    if (predicate(cards)) return cards;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for a QDevBot native notification; observed ${cards.length} QDevBot card(s)`);
}

export function activateQdevbotNotification(card: QdevbotNotificationCard): void {
  const script = `${notificationElements}
on run argv
  set wantedIndex to (item 1 of argv) as integer
  set wantedLabel to item 2 of argv
  set cards to qdevbotElements()
  if wantedIndex < 1 or wantedIndex > (count of cards) then error "QDevBot notification card identity is no longer present"
  set elementRef to item wantedIndex of cards
  if qdevbotCardLabel(elementRef) is not wantedLabel then error "QDevBot notification card identity changed before activation"
  try
    perform action "AXPress" of elementRef
  on error
    click elementRef
  end try
end run
`;
  const match = card.identity.match(/^notification-center-card-(\d+)$/);
  if (!match) throw new Error(`Invalid QDevBot notification card identity: ${card.identity}`);
  run(script, [match[1]!, card.label]);
}
