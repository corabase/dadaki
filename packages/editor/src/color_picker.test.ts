import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openColorPicker, parseHex } from './color_picker';

const red = { r: 1, g: 0, b: 0, a: 1 };
const input = (cls: string, nth = 0) =>
    document.querySelectorAll<HTMLInputElement>(`.cp-popover .${cls}`)[nth];
const type = (el: HTMLInputElement, value: string, event: string) => {
    el.value = value;
    el.dispatchEvent(new Event(event));
};
const popover = () => document.querySelector<HTMLElement>('.cp-popover')!;

let anchor: HTMLElement;
let onInput: ReturnType<typeof vi.fn<(c: unknown) => void>>;
let onChange: ReturnType<typeof vi.fn<(c: unknown) => void>>;
beforeEach(async () => {
    anchor = document.body.appendChild(document.createElement('button'));
    onInput = vi.fn();
    onChange = vi.fn();
    openColorPicker(anchor, red, { onInput, onChange });
    await new Promise((r) => setTimeout(r)); // listeners attach after the click
});
const pressEscape = () => {
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e;
};

describe('color picker', () => {
    it('does not commit a settled color again on close', () => {
        type(input('cp-hex'), '00ff00', 'change');
        expect(onChange).toHaveBeenCalledTimes(1);
        pressEscape();
        expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('commits an unsettled edit on close, or when opened for something else', () => {
        type(input('cp-num'), '10', 'input');
        expect(onChange).not.toHaveBeenCalled();
        openColorPicker(anchor, red, { onInput() {} });
        expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('keeps Escape to itself', () => {
        const heard = vi.fn();
        document.body.addEventListener('keydown', heard);
        const e = pressEscape();
        document.body.removeEventListener('keydown', heard);
        expect(popover().style.display).toBe('none');
        expect(heard).not.toHaveBeenCalled();
        expect(e.defaultPrevented).toBe(true);
    });

    it('stays put when its swatch has been rebuilt', () => {
        popover().style.left = '123px';
        anchor.remove();
        window.dispatchEvent(new Event('resize'));
        expect(popover().style.left).toBe('123px');
    });

    it('reads #RGBA', () => {
        expect(parseHex('#f008')).toEqual({ r: 1, g: 0, b: 0, a: 0x88 / 255 });
    });
});
