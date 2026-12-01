// @vitest-environment jsdom
/**
 * Save SVG: the exported picture is the rendered schematic, framed to the
 * whole drawing, on white paper with its own (light) styles.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getExampleById } from '../data/examples';
import { buildSchematicNetlist } from '../schematic/netlist';
import { drawingBounds, layoutSchematic, netWires } from '../schematic/layout';
import { SchematicDrawing } from '../schematic/SchematicView';
import { schematicSvgString } from '../schematic/download';
import { exampleToSchematicInput } from './schematic-helpers';

describe('schematic SVG export', () => {
  it('serializes the drawing as a standalone, printable SVG', () => {
    const layout = layoutSchematic(buildSchematicNetlist(exampleToSchematicInput(getExampleById('ky-040-rotary-encoder')! as any)));
    const net = netWires(layout)[0].net;
    const markup = renderToStaticMarkup(
      createElement(
        'svg',
        { xmlns: 'http://www.w3.org/2000/svg' },
        createElement(SchematicDrawing, { layout, selectedNet: net }),
      ),
    );
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
    const g = doc.querySelector('g.sch-drawing') as SVGGElement;
    expect(g).toBeTruthy();
    const b = drawingBounds(layout);
    const box = { x: b.x1 - 10, y: b.y1 - 10, w: b.x2 - b.x1 + 20, h: b.y2 - b.y1 + 20 };
    const svg = schematicSvgString(g, box, 'demo schematic');

    const out = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const root = out.documentElement;
    expect(root.getAttribute('viewBox')).toBe(`${box.x} ${box.y} ${box.w} ${box.h}`);
    expect(root.getAttribute('width')).toBe(`${box.w}mm`);
    // White paper behind everything, styles inside the file, no app variables.
    const bg = root.querySelector('rect');
    expect(bg?.getAttribute('fill')).toBe('#ffffff');
    expect(root.querySelector('style')?.textContent).toContain('.sch-net-wire');
    expect(svg).not.toContain('var(--');
    // Every wire and part made it across; the screen highlight did not.
    expect(root.querySelectorAll('polyline.sch-net-wire').length).toBe(netWires(layout).length);
    expect(root.querySelectorAll('g.sch-part').length).toBe(layout.parts.length);
    expect(root.querySelector('.sch-net-wire--active')).toBeNull();
    expect(root.querySelector('title')?.textContent).toBe('demo schematic');
  });
});
