/** Splits streamed text into JSON lines, whatever way the chunks fall. */
export function ndjsonReader(onEvent: (event: Record<string, unknown>) => void) {
  let buffer = "";
  const emit = (line: string) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return; // a line cut off by a dropped connection
    }
    onEvent(event);
  };
  return {
    push(text: string) {
      buffer += text;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(emit);
    },
    end() {
      emit(buffer);
      buffer = "";
    },
  };
}
