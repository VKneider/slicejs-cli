import fs from 'fs-extra';
import path from 'path';
import Validations from '../Validations.js';
import Print from '../Print.js';
import { getSrcPath, getProjectRoot } from '../utils/PathHelper.js';
import { reportAgenticError, reportCommandGate } from '../utils/DiagnosticReporter.js';

function deleteComponent(componentName, category, options = {}) {
    const asJson = Boolean(options?.json);
    const silent = asJson || Boolean(options?.silent);
    const projectRoot = getProjectRoot(import.meta.url);

    // Validation: Component name is required
    if (!componentName) {
        return reportAgenticError({
            command: 'slice component delete',
            code: 'component.name-required',
            message: 'Component name is required to delete.',
            fix: 'Re-run with: slice component delete <ComponentName> -c <Category> -y',
            json: asJson,
            setExitCode: false
        });
    }

    // Validation: Valid component name
    if (!Validations.isValidComponentName(componentName)) {
        return reportAgenticError({
            command: 'slice component delete',
            code: 'component.invalid-name',
            component: componentName,
            message: `Invalid component name "${componentName}". Names must start with a letter and contain only alphanumeric characters.`,
            fix: 'Run "slice component list --json" to inspect valid component names.',
            json: asJson,
            setExitCode: false
        });
    }

    // Components follow a PascalCase convention: normalize the initial so the
    // lookup matches the folder name created by `slice component create`.
    componentName = componentName.charAt(0).toUpperCase() + componentName.slice(1);

    // Validation: Valid category
    let flagCategory = Validations.isValidCategory(category);

    if (!flagCategory.isValid) {
        const categories = Validations.getCategories();
        const availableCategories = categories ? Object.keys(categories).join(', ') : '(none configured)';
        return reportAgenticError({
            command: 'slice component delete',
            code: 'component.invalid-category',
            component: componentName,
            message: `Invalid category "${category}". Available categories: ${availableCategories}.`,
            fix: 'Run "slice component list --json" to verify the component category.',
            json: asJson,
            setExitCode: false
        });
    }
    category = flagCategory.category;

    const categoryPath = Validations.getCategoryPath(category);
    const categoryPathClean = categoryPath ? categoryPath.replace(/^[/\\]+/, '') : '';
    const componentDir = getSrcPath(import.meta.url, categoryPathClean, componentName);
    const relComponentDir = path.relative(projectRoot, componentDir).replace(/\\/g, '/');

    // Check if component directory exists
    if (!fs.existsSync(componentDir)) {
        return reportAgenticError({
            command: 'slice component delete',
            code: 'component.not-found',
            component: componentName,
            file: relComponentDir,
            message: `Component "${componentName}" does not exist in category "${category}".`,
            fix: 'Run "slice component list --json" to check installed components and categories.',
            json: asJson,
            setExitCode: false
        });
    }

    // Verify it's a directory
    try {
        const stats = fs.statSync(componentDir);
        if (!stats.isDirectory()) {
            return reportAgenticError({
                command: 'slice component delete',
                code: 'component.not-directory',
                component: componentName,
                file: relComponentDir,
                message: `"${relComponentDir}" is not a valid component directory.`,
                fix: 'Verify the path and remove the file manually if needed.',
                json: asJson,
                setExitCode: false
            });
        }
    } catch (error) {
        return reportAgenticError({
            command: 'slice component delete',
            code: 'component.access-failed',
            component: componentName,
            file: relComponentDir,
            message: `Failed to access component directory "${relComponentDir}": ${error.message}`,
            fix: 'Check filesystem permissions and re-run "slice component delete".',
            json: asJson,
            setExitCode: false
        });
    }

    // Try to delete the component directory and its contents
    try {
        const files = fs.readdirSync(componentDir);
        if (!silent) Print.info(`Deleting ${files.length} file(s) from component directory...`);

        fs.removeSync(componentDir);

        if (asJson) {
            reportCommandGate({
                ok: true,
                command: 'slice component delete',
                findings: [],
                data: {
                    name: componentName,
                    category,
                    directory: relComponentDir,
                    deletedFilesCount: files.length
                },
                nextSteps: ['Run "slice doctor" to ensure no routes or slice.build() calls still reference the deleted component.'],
                json: true
            });
        }
        return true;
    } catch (error) {
        return reportAgenticError({
            command: 'slice component delete',
            code: 'component.delete-failed',
            component: componentName,
            file: relComponentDir,
            message: `Failed to delete component "${componentName}" at "${relComponentDir}": ${error.message}`,
            fix: 'Close any process locking files inside that folder and re-run "slice component delete".',
            json: asJson,
            setExitCode: false
        });
    }
}

export default deleteComponent;
