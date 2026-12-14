
import componentTemplates from './VisualComponentTemplate.js';
import fs from 'fs-extra';
import path from 'path';
import Validations from '../Validations.js';
import Print from '../Print.js';
import { getSrcPath, getProjectRoot } from '../utils/PathHelper.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';

function createComponent(componentName, category, options = {}) {
    const asJson = Boolean(options?.json);
    const silent = asJson || Boolean(options?.silent);
    const projectRoot = getProjectRoot(import.meta.url);

    // Validation: Component name is required
    if (!componentName) {
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.name-required',
            message: 'Component name is required.',
            fix: 'Re-run with: slice component create <ComponentName> -c AppComponents',
            json: asJson,
            setExitCode: false
        });
    }

    // Validation: Valid component name
    if (!Validations.isValidComponentName(componentName)) {
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.invalid-name',
            component: componentName,
            message: `Invalid component name "${componentName}". Names must start with a letter and contain only alphanumeric characters (e.g. Button, UserCard, NavBar).`,
            fix: 'Re-run with an alphanumeric PascalCase name: slice component create UserCard -c AppComponents',
            json: asJson,
            setExitCode: false
        });
    }

    // Components follow a PascalCase convention: normalize the initial to
    // uppercase so the folder name, registry entry and existence checks agree.
    componentName = componentName.charAt(0).toUpperCase() + componentName.slice(1);

    // Validation: Component already exists
    if (Validations.componentExists(componentName)) {
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.already-exists',
            component: componentName,
            message: `Component "${componentName}" already exists in your project.`,
            fix: `Choose a different name or delete it first: slice component delete ${componentName} -c ${category || '<Category>'} -y`,
            json: asJson,
            setExitCode: false
        });
    }

    // Validation: Valid category
    let flagCategory = Validations.isValidCategory(category);

    if (!flagCategory.isValid) {
        const categories = Validations.getCategories();
        const availableCategories = categories ? Object.keys(categories).join(', ') : '(none configured)';
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.invalid-category',
            component: componentName,
            message: `Invalid category "${category}". Available categories: ${availableCategories}.`,
            fix: `Re-run with a valid category: slice component create ${componentName} -c ${categories ? Object.keys(categories)[0] : 'AppComponents'}`,
            json: asJson,
            setExitCode: false
        });
    }
    category = flagCategory.category;

    // Create class name and file name (componentName is already PascalCase).
    const className = componentName;
    const fileName = `${className}.js`;
    let template;

    const type = Validations.getCategoryType(category);

    // Generate template based on type
    if (type === 'Visual') {
        template = componentTemplates.visual(className);
    } else if (type === 'Service') {
        template = componentTemplates.service(className);
    } else {
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.unsupported-type',
            component: componentName,
            file: 'src/sliceConfig.json',
            message: `Unsupported component type "${type}" for category "${category}". Only "Visual" and "Service" are supported.`,
            fix: `Set paths.components.${category}.type to "Visual" or "Service" in src/sliceConfig.json.`,
            json: asJson,
            setExitCode: false
        });
    }

    const categoryPath = Validations.getCategoryPath(category);
    const categoryPathClean = categoryPath ? categoryPath.replace(/^[/\\]+/, '') : '';
    const componentDir = getSrcPath(import.meta.url, categoryPathClean, className);
    const relComponentDir = path.relative(projectRoot, componentDir).replace(/\\/g, '/');

    try {
        // Create component directory
        fs.ensureDirSync(componentDir);
    } catch (error) {
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.dir-create-failed',
            component: componentName,
            file: relComponentDir,
            message: `Failed to create component directory "${relComponentDir}": ${error.message}`,
            fix: 'Check filesystem permissions and re-run "slice component create".',
            json: asJson,
            setExitCode: false
        });
    }

    // Determine the file path
    let componentPath = path.join(componentDir, fileName);

    // Verify if the file already exists (double check)
    if (fs.existsSync(componentPath)) {
        return reportAgenticError({
            command: 'slice component create',
            code: 'component.file-already-exists',
            component: componentName,
            file: path.relative(projectRoot, componentPath).replace(/\\/g, '/'),
            message: `Component file already exists at "${path.relative(projectRoot, componentPath).replace(/\\/g, '/')}".`,
            fix: 'Run "slice component list" to sync components.js or pick a different component name.',
            json: asJson,
            setExitCode: false
        });
    }

    try {
        // Write component code to file
        fs.writeFileSync(componentPath, template);
        const createdFiles = [path.relative(projectRoot, componentPath).replace(/\\/g, '/')];

        // If Visual, create additional files (CSS and HTML)
        if (type === 'Visual') {
            const cssPath = path.join(componentDir, `${className}.css`);
            const htmlPath = path.join(componentDir, `${className}.html`);

            fs.writeFileSync(cssPath, '/* Styles for ' + componentName + ' component */\n');
            fs.writeFileSync(htmlPath, `<div class="${componentName.toLowerCase()}">\n  ${componentName}\n</div>`);
            createdFiles.push(
                path.relative(projectRoot, cssPath).replace(/\\/g, '/'),
                path.relative(projectRoot, htmlPath).replace(/\\/g, '/')
            );

            if (!silent) Print.info(`Created files: ${fileName}, ${className}.css, ${className}.html`);
        } else {
            if (!silent) Print.info(`Created file: ${fileName}`);
        }

        if (asJson) {
            reportCommandGate({
                ok: true,
                command: 'slice component create',
                findings: [],
                data: {
                    name: componentName,
                    category,
                    type,
                    directory: relComponentDir,
                    files: createdFiles
                },
                nextSteps: ['Run "slice doctor" or "slice types generate" after defining static props.'],
                json: true
            });
        }

        return true;
    } catch (error) {
        // Try to clean up partially created files
        try {
            if (fs.existsSync(componentDir)) {
                fs.removeSync(componentDir);
                if (!silent) Print.info('Cleaned up partial files');
            }
        } catch {
            if (!silent) Print.warning('Could not clean up partial files. You may need to delete them manually');
        }

        return reportAgenticError({
            command: 'slice component create',
            code: 'component.write-failed',
            component: componentName,
            file: relComponentDir,
            message: `Failed to create component files: ${error.message}`,
            fix: 'Verify filesystem permissions and re-run "slice component create".',
            json: asJson,
            setExitCode: false
        });
    }
}

export default createComponent;

