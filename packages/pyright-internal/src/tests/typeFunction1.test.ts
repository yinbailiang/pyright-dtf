/*
 * typeFunction1.test.ts
 * Copyright (c) Microsoft Corporation.
 * Licensed under the MIT license.
 *
 * Unit tests for declarative type function evaluation
 * (TypeForm-returning __class_getitem__).
 */

import { ConfigOptions } from '../common/configOptions';
import { PythonVersion } from '../common/pythonVersion';
import { Uri } from '../common/uri/uri';
import * as TestUtils from './testUtils';

function createConfigOptions() {
    const configOptions = new ConfigOptions(Uri.empty());
    configOptions.defaultPythonVersion = PythonVersion.create(3, 16);
    return configOptions;
}

test('TypeFunction1', () => {
    const analysisResults = TestUtils.typeAnalyzeSampleFiles(['typeFunction1.py'], createConfigOptions());
    TestUtils.validateResults(analysisResults, 0);
});

test('TypeFunction2', () => {
    const analysisResults = TestUtils.typeAnalyzeSampleFiles(['typeFunction2.py'], createConfigOptions());
    TestUtils.validateResults(analysisResults, 3);
});
