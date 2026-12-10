/**
 * Key naming used across adapters (DOM-style names such as "ArrowRight", "Space", "Control", "a"), with
 * translations to Windows virtual-key codes (for posting / polling) and from SDL scancodes (as stored by
 * SDL-based games in their key maps). Generic: no game-specific bindings here.
 */
const VK: Record<string, number> = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0d, Shift: 0x10, Control: 0x11, Alt: 0x12, Pause: 0x13, CapsLock: 0x14, Escape: 0x1b, Space: 0x20,
  PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24, ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28, Insert: 0x2d, Delete: 0x2e,
  ShiftLeft: 0xa0, ShiftRight: 0xa1, ControlLeft: 0xa2, ControlRight: 0xa3, AltLeft: 0xa4, AltRight: 0xa5,
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75, F7: 0x76, F8: 0x77, F9: 0x78, F10: 0x79, F11: 0x7a, F12: 0x7b,
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};
for (let c = 0; c < 26; c++) VK[String.fromCharCode(97 + c)] = 0x41 + c;
for (let d = 0; d <= 9; d++) VK[String(d)] = 0x30 + d;

export function keyToVk(key: string): number | undefined {
  return VK[key] ?? VK[key.toLowerCase()];
}

export function vkToKey(vk: number): string | undefined {
  for (const [k, v] of Object.entries(VK)) if (v === vk) return k;
  return undefined;
}

/** SDL2 scancodes (SDL_scancode.h) → key names. */
const SDL: Record<number, string> = {
  40: 'Enter', 41: 'Escape', 42: 'Backspace', 43: 'Tab', 44: 'Space', 45: '-', 46: '=', 47: '[', 48: ']', 49: '\\', 51: ';', 52: "'", 53: '`', 54: ',', 55: '.', 56: '/', 57: 'CapsLock',
  72: 'Pause', 73: 'Insert', 74: 'Home', 75: 'PageUp', 76: 'Delete', 77: 'End', 78: 'PageDown', 79: 'ArrowRight', 80: 'ArrowLeft', 81: 'ArrowDown', 82: 'ArrowUp',
  224: 'ControlLeft', 225: 'ShiftLeft', 226: 'AltLeft', 228: 'ControlRight', 229: 'ShiftRight', 230: 'AltRight',
};
for (let c = 0; c < 26; c++) SDL[4 + c] = String.fromCharCode(97 + c);
for (let d = 1; d <= 9; d++) SDL[29 + d] = String(d);
SDL[39] = '0';
for (let f = 1; f <= 12; f++) SDL[57 + f] = `F${f}`;

export function sdlScancodeToKey(code: number): string | undefined {
  return SDL[code];
}
