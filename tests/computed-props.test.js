import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import { withTestProject } from './helpers/setup.js';
import {
  extractStaticPropsFromSource,
  findComputedPropFields,
  generateTypesFile,
  validateComponentProps
} from '../commands/types/types.js';

const component = (propsSource) => `export default class Widget extends HTMLElement {
  static props = ${propsSource};
}
`;

test('literal metadata is clean', () => {
  const source = component(`{
    label: { type: 'string' },
    size: { type: 'string', allowedValues: ['sm', 'lg'] },
    config: { type: 'object', schema: { id: { type: 'number' } } },
    rows: { type: 'array', items: { type: 'string' } }
  }`);

  assert.deepEqual(findComputedPropFields(source), []);
});

test('local const bindings, Object.freeze, spreads, member access, and whole shared props resolve cleanly', () => {
  const source = `
const TYPE_STRING = 'string';
const BASE_SIZES = Object.freeze(['sm', 'md']);
const SIZES = [...BASE_SIZES, 'lg'];
const CFG = { nested: { type: TYPE_STRING, allowedValues: SIZES } };
const FIELD = { type: TYPE_STRING, default: () => '' };
const BASE = { title: { type: TYPE_STRING } };
const SHARED = {
  ...BASE,
  size: CFG.nested,
  config: { type: 'object', schema: { id: FIELD } },
  rows: { type: 'array', items: FIELD }
};
${component('SHARED')}`;

  assert.deepEqual(findComputedPropFields(source), []);
  assert.deepEqual(extractStaticPropsFromSource(source), {
    title: { type: 'string', required: false },
    size: { type: 'string', required: false, allowedValues: ['sm', 'md', 'lg'] },
    config: {
      type: 'object',
      required: false,
      schema: { id: { type: 'string', required: false } }
    },
    rows: {
      type: 'array',
      required: false,
      items: { type: 'string', required: false }
    }
  });
});

test('imported constants (named, default, namespace, re-exports) resolve in extractStaticProps, validateComponentProps and generateTypesFile', async () => {
  await withTestProject(async (root) => {
    await fs.ensureDir(path.join(root, 'src', 'Components', 'shared'));
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'shared', 'tokens.js'),
      `export const BASE_SIZES = ['sm', 'md'];
export const TONES = Object.freeze(['neutral', 'danger']);
export default { type: 'string', allowedValues: ['plain', 'card'] };\n`
    );
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'shared', 'props.js'),
      `import { BASE_SIZES } from './tokens.js';
export { TONES } from './tokens.js';
export const SIZE_VALUES = [...BASE_SIZES, 'lg'];\n`
    );
    const widgetFile = path.join(root, 'src', 'Components', 'Visual', 'Widget', 'Widget.js');
    await fs.writeFile(
      widgetFile,
      `import surfaceProp, * as tokens from '../../shared/tokens.js';
import { SIZE_VALUES, TONES } from '../../shared/props.js';
export default class Widget extends HTMLElement {
  static props = {
    size: { type: 'string', default: 'md', allowedValues: SIZE_VALUES },
    tone: { type: 'string', default: 'neutral', allowedValues: TONES },
    altTone: { type: 'string', allowedValues: tokens.TONES },
    surface: surfaceProp
  };
}\n`
    );

    const source = await fs.readFile(widgetFile, 'utf8');
    assert.deepEqual(findComputedPropFields(source, widgetFile), []);
    assert.deepEqual(extractStaticPropsFromSource(source, widgetFile), {
      size: { type: 'string', required: false, allowedValues: ['sm', 'md', 'lg'] },
      tone: { type: 'string', required: false, allowedValues: ['neutral', 'danger'] },
      altTone: { type: 'string', required: false, allowedValues: ['neutral', 'danger'] },
      surface: { type: 'string', required: false, allowedValues: ['plain', 'card'] }
    });

    const { warnings, errors } = await validateComponentProps({ projectRoot: root });
    assert.deepEqual(errors, []);
    const computedWarnings = warnings.filter((w) => w.component === 'Widget' && w.code === 'prop.computed-metadata');
    assert.deepEqual(computedWarnings, []);

    const targetPath = path.join(root, 'src', 'slice-build.generated.d.ts');
    const { outputPath } = await generateTypesFile({ projectRoot: root, outputPath: targetPath });
    const dts = await fs.readFile(outputPath, 'utf8');
    assert.match(dts, /size\?: 'sm' \| 'md' \| 'lg';/);
    assert.match(dts, /tone\?: 'neutral' \| 'danger';/);
    assert.match(dts, /altTone\?: 'neutral' \| 'danger';/);
    assert.match(dts, /surface\?: 'plain' \| 'card';/);
  }, { visualComponents: ['Widget'] });
});

test('Object.keys/values, pure array transforms (flatMap/map/concat), and union type arrays resolve cleanly', async () => {
  await withTestProject(async (root) => {
    await fs.ensureDir(path.join(root, 'src', 'Components', 'shared'));
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'shared', 'variants.js'),
      `export const SIDES = ['top', 'bottom'];
export const PLACEMENTS = SIDES.flatMap((side) => [side, \`\${side}-start\`]);
export const VARIANT_ALIASES = { flat: 'outlined', raised: 'elevated' };
export const ICON_TYPES = ['string', 'object'];\n`
    );
    const widgetFile = path.join(root, 'src', 'Components', 'Visual', 'Widget', 'Widget.js');
    await fs.writeFile(
      widgetFile,
      `import { PLACEMENTS, VARIANT_ALIASES, ICON_TYPES } from '../../shared/variants.js';
const BASE_VARIANTS = ['outlined', 'elevated'];
export default class Widget extends HTMLElement {
  static props = {
    placement: { type: 'string', default: 'top', allowedValues: PLACEMENTS },
    variant: { type: 'string', default: 'outlined', allowedValues: [...BASE_VARIANTS, ...Object.keys(VARIANT_ALIASES)] },
    aliasTargets: { type: 'string', allowedValues: Object.values(VARIANT_ALIASES) },
    icon: { type: ['string', 'object'], default: null },
    headerIcon: { type: ICON_TYPES, default: null }
  };
}\n`
    );

    const source = await fs.readFile(widgetFile, 'utf8');
    assert.deepEqual(findComputedPropFields(source, widgetFile), []);
    assert.deepEqual(extractStaticPropsFromSource(source, widgetFile), {
      placement: { type: 'string', required: false, allowedValues: ['top', 'top-start', 'bottom', 'bottom-start'] },
      variant: { type: 'string', required: false, allowedValues: ['outlined', 'elevated', 'flat', 'raised'] },
      aliasTargets: { type: 'string', required: false, allowedValues: ['outlined', 'elevated'] },
      icon: { type: ['string', 'object'], required: false },
      headerIcon: { type: ['string', 'object'], required: false }
    });

    const { warnings, errors } = await validateComponentProps({ projectRoot: root });
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings.filter((w) => w.component === 'Widget'), []);

    const targetPath = path.join(root, 'src', 'slice-build.generated.d.ts');
    const { outputPath } = await generateTypesFile({ projectRoot: root, outputPath: targetPath });
    const dts = await fs.readFile(outputPath, 'utf8');
    assert.match(dts, /placement\?: 'top' \| 'top-start' \| 'bottom' \| 'bottom-start';/);
    assert.match(dts, /variant\?: 'outlined' \| 'elevated' \| 'flat' \| 'raised';/);
    assert.match(dts, /icon\?: string \| Record<string, unknown>;/);
    assert.match(dts, /headerIcon\?: string \| Record<string, unknown>;/);
  }, { visualComponents: ['Widget'] });
});

test('invalid union member type is reported as prop.invalid-type', async () => {
  await withTestProject(async (root) => {
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'Visual', 'Widget', 'Widget.js'),
      component("{ icon: { type: ['string', 'bogus'] } }")
    );
    const { errors } = await validateComponentProps({ projectRoot: root });
    assert.ok(errors.some((e) => e.component === 'Widget' && e.prop === 'icon' && e.code === 'prop.invalid-type'));
  }, { visualComponents: ['Widget'] });
});

test('genuinely dynamic expressions, mutable let bindings, and cyclic consts are still reported', () => {
  const dynamicCall = component(`{
    label: { type: getType() },
    size: { type: 'string', allowedValues: getSizes() },
    config: { type: 'object', schema: { id: getField() } },
    rows: { type: 'array', items: getItem() }
  }`);
  assert.deepEqual(findComputedPropFields(dynamicCall), [
    { prop: 'label', field: 'type' },
    { prop: 'size', field: 'allowedValues' },
    { prop: 'config.id', field: 'metadata' },
    { prop: 'rows.items', field: 'metadata' }
  ]);

  const mutableLet = `let SIZES = ['sm', 'lg'];
${component("{ size: { type: 'string', allowedValues: SIZES } }")}`;
  assert.deepEqual(findComputedPropFields(mutableLet), [{ prop: 'size', field: 'allowedValues' }]);

  const cyclic = `const A = B;
const B = A;
${component('{ label: { type: A } }')}`;
  assert.deepEqual(findComputedPropFields(cyclic), [{ prop: 'label', field: 'type' }]);

  const dynamicWholeProps = component('getProps()');
  assert.deepEqual(findComputedPropFields(dynamicWholeProps), [{ prop: 'props', field: 'metadata' }]);
});

test('build and doctor report dynamic expressions with prop.computed-metadata instead of generic type any', async () => {
  await withTestProject(async (root) => {
    await fs.writeFile(
      path.join(root, 'src', 'Components', 'Visual', 'Widget', 'Widget.js'),
      `const TYPE_STRING = getDynamicType();
${component('{ label: { type: TYPE_STRING } }')}`
    );

    const { warnings } = await validateComponentProps({ projectRoot: root });
    const widgetWarnings = warnings.filter((warning) => warning.component === 'Widget');
    const messages = widgetWarnings.map((warning) => warning.message);

    assert.ok(widgetWarnings.some((w) => w.code === 'prop.computed-metadata'), messages.join('\n'));
    assert.ok(!messages.some((message) => /uses type "any"/.test(message)), 'the generic warning would hide the cause');
  }, { visualComponents: ['Widget'] });
});
