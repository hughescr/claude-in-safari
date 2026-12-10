import { describe, expect, it } from 'bun:test';
import { isNonContentTag } from '@/extension/dom/non-content-tags';

describe('isNonContentTag', () => {
    it('is true for the tags whose content is never page text', () => {
        for(const tag of ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']) {
            expect(isNonContentTag(tag)).toBe(true);
        }
    });

    it('is false for content tags and is case-sensitive like Element.tagName of HTML elements', () => {
        for(const tag of ['DIV', 'BUTTON', 'BODY', 'script', '']) {
            expect(isNonContentTag(tag)).toBe(false);
        }
    });
});
