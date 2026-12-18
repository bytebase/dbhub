import { describe, it, expect } from 'vitest';
import { bigIntReplacer, createToolSuccessResponse } from '../response-formatter.js';

describe('BigInt handling', () => {
  describe('bigIntReplacer', () => {
    it('should convert safe BigInt values to Number', () => {
      expect(bigIntReplacer('id', BigInt(42))).toBe(42);
      expect(bigIntReplacer('id', BigInt(0))).toBe(0);
      expect(bigIntReplacer('id', BigInt(-100))).toBe(-100);
      expect(bigIntReplacer('id', BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
      expect(bigIntReplacer('id', BigInt(Number.MIN_SAFE_INTEGER))).toBe(Number.MIN_SAFE_INTEGER);
    });

    it('should convert unsafe BigInt values to string', () => {
      const largeValue = BigInt('2033735037361704962');
      expect(bigIntReplacer('id', largeValue)).toBe('2033735037361704962');

      const beyondMax = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1);
      expect(bigIntReplacer('id', beyondMax)).toBe(beyondMax.toString());

      const belowMin = BigInt(Number.MIN_SAFE_INTEGER) - BigInt(1);
      expect(bigIntReplacer('id', belowMin)).toBe(belowMin.toString());
    });

    it('should convert non-finite numbers to strings so they are not serialized as null', () => {
      expect(bigIntReplacer('f8', NaN)).toBe('NaN');
      expect(bigIntReplacer('f8', Infinity)).toBe('Infinity');
      expect(bigIntReplacer('f8', -Infinity)).toBe('-Infinity');

      const response = createToolSuccessResponse({
        rows: [{ id: 2, f8: NaN }, { id: 3, f8: Infinity }, { id: 4, f8: -Infinity }, { id: 7, f8: null }],
        count: 4,
      });
      const parsed = JSON.parse(response.content[0].text);
      expect(parsed.data.rows).toEqual([
        { id: 2, f8: 'NaN' },
        { id: 3, f8: 'Infinity' },
        { id: 4, f8: '-Infinity' },
        { id: 7, f8: null },
      ]);
    });

    it('should serialize binary values as hex strings instead of byte arrays', () => {
      const response = createToolSuccessResponse({
        rows: [
          { id: 1, pg_bytea: Buffer.from('Hello'), sqlite_blob: new Uint8Array([72, 101, 108, 108, 111]) },
          { id: 2, pg_bytea: Buffer.alloc(0), sqlite_blob: null },
          // A JSON column shaped like Buffer.toJSON() output is not binary data
          { id: 3, pg_bytea: { type: 'Buffer', data: [1, 2] }, sqlite_blob: [1, 2] },
        ],
        count: 3,
      });
      const parsed = JSON.parse(response.content[0].text);
      expect(parsed.data.rows).toEqual([
        { id: 1, pg_bytea: '0x48656c6c6f', sqlite_blob: '0x48656c6c6f' },
        { id: 2, pg_bytea: '0x', sqlite_blob: null },
        { id: 3, pg_bytea: { type: 'Buffer', data: [1, 2] }, sqlite_blob: [1, 2] },
      ]);
    });

    it('should keep binary output proportional to the value size', () => {
      const response = createToolSuccessResponse({ rows: [{ data: Buffer.alloc(65536, 0xab) }], count: 1 });
      expect(response.content[0].text.length).toBeLessThan(2 * 65536 + 200);
    });

    it('should pass through non-BigInt values unchanged', () => {
      expect(bigIntReplacer('key', 42)).toBe(42);
      expect(bigIntReplacer('key', 'hello')).toBe('hello');
      expect(bigIntReplacer('key', null)).toBe(null);
      expect(bigIntReplacer('key', true)).toBe(true);
    });
  });

  describe('JSON serialization with BigInt', () => {
    it('should serialize query results with mixed BigInt values correctly', () => {
      const rows = [
        { id: BigInt('2033735037361704962'), name: 'test', count: BigInt(42) },
      ];
      const response = createToolSuccessResponse({ rows, count: 1 });
      const parsed = JSON.parse(response.content[0].text);

      // Large BigInt should become string
      expect(parsed.data.rows[0].id).toBe('2033735037361704962');
      // Safe BigInt should become number
      expect(parsed.data.rows[0].count).toBe(42);
      // Regular values unchanged
      expect(parsed.data.rows[0].name).toBe('test');
    });
  });
});
