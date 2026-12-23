import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyDevChange } from '../commands/startServer/watchServer.js';

test('classifyDevChange maps API files to server restart', () => {
  assert.deepEqual(classifyDevChange('api/index.js'), {
    action: 'restart',
    file: 'api/index.js'
  });
  assert.deepEqual(classifyDevChange('C:\\proj\\api\\routes\\users.js'), {
    action: 'restart',
    file: 'api/routes/users.js'
  });
});

test('classifyDevChange maps component, theme, global, and app CSS edits to hot-swap', () => {
  assert.deepEqual(classifyDevChange('src/Components/Visual/Button/Button.css', 'change'), {
    action: 'css-update',
    kind: 'component',
    name: 'Button',
    url: '/Components/Visual/Button/Button.css',
    file: 'src/Components/Visual/Button/Button.css'
  });

  assert.deepEqual(classifyDevChange('src\\public\\Themes\\Dark.css', 'change'), {
    action: 'css-update',
    kind: 'theme',
    name: 'Dark',
    url: '/Themes/Dark.css',
    file: 'src/public/Themes/Dark.css'
  });

  assert.deepEqual(classifyDevChange('src/public/Styles/tokens.css', 'change'), {
    action: 'css-update',
    kind: 'style',
    name: 'tokens',
    url: '/Styles/tokens.css',
    file: 'src/public/Styles/tokens.css'
  });

  assert.deepEqual(classifyDevChange('src/App/style.css', 'change'), {
    action: 'css-update',
    kind: 'link',
    url: '/App/style.css',
    file: 'src/App/style.css'
  });
});

test('classifyDevChange maps JS, HTML, routes, config, and locales to browser reload and syncs registry on component add/unlink', () => {
  assert.deepEqual(classifyDevChange('src/Components/Visual/Button/Button.js', 'change'), {
    action: 'reload',
    syncRegistry: false,
    file: 'src/Components/Visual/Button/Button.js'
  });

  assert.deepEqual(classifyDevChange('src/Components/Visual/NewWidget/NewWidget.js', 'add'), {
    action: 'reload',
    syncRegistry: true,
    file: 'src/Components/Visual/NewWidget/NewWidget.js'
  });

  assert.deepEqual(classifyDevChange('src/Components/Visual/OldWidget/OldWidget.js', 'unlink'), {
    action: 'reload',
    syncRegistry: true,
    file: 'src/Components/Visual/OldWidget/OldWidget.js'
  });

  assert.deepEqual(classifyDevChange('src/Components/Visual/Button/Button.html', 'change'), {
    action: 'reload',
    syncRegistry: false,
    file: 'src/Components/Visual/Button/Button.html'
  });

  assert.deepEqual(classifyDevChange('src/routes.js', 'change'), {
    action: 'reload',
    syncRegistry: false,
    file: 'src/routes.js'
  });

  assert.deepEqual(classifyDevChange('src/locales/es/common.json', 'change'), {
    action: 'reload',
    syncRegistry: false,
    file: 'src/locales/es/common.json'
  });
});

test('classifyDevChange ignores generated files, dist, node_modules, and components.js to prevent reload loops', () => {
  assert.equal(classifyDevChange('src/Components/components.js', 'change'), null);
  assert.equal(classifyDevChange('src/slice-build.generated.d.ts', 'change'), null);
  assert.equal(classifyDevChange('src/slice-events.generated.js', 'change'), null);
  assert.equal(classifyDevChange('AGENTS.md', 'change'), null);
  assert.equal(classifyDevChange('dist/bundles/slice-bundle.critical.js', 'change'), null);
  assert.equal(classifyDevChange('node_modules/pkg/index.js', 'change'), null);
  assert.equal(classifyDevChange('.slice-deps/cache.js', 'change'), null);
});
