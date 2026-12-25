/**
 * Schema Sanitizer
 * Cleans and transforms JSON schemas for Gemini/Antigravity API compatibility
 *
 * Uses a multi-phase pipeline matching opencode-antigravity-auth approach:
 * - Phase 1: Resolve internal $refs against $defs/definitions (inlining
 *   the referenced schema); only unresolvable/external/cyclic refs
 *   degrade to description hints
 * - Phase 2a: Merge allOf schemas
 * - Phase 2b: Flatten anyOf/oneOf (select best option)
 * - Phase 2c: Flatten type arrays + update required for nullable
 * - Phase 3: Remove unsupported keywords (a schema-valued
 *   additionalProperties — a map type — is preserved and cleaned)
 * - Phase 4: Final cleanup (required array validation)
 *
 * Pipeline order matters: cleanSchema must run BEFORE sanitizeSchema.
 * sanitizeSchema is an allowlist; running it first used to strip
 * anyOf/$ref/additionalProperties before cleanSchema could resolve
 * them, collapsing such properties into a mandatory {reason} placeholder.
 */

/**
 * Append a hint to a schema's description field.
 * Format: "existing (hint)" or just "hint" if no existing description.
 *
 * @param {Object} schema - Schema object to modify
 * @param {string} hint - Hint text to append
 * @returns {Object} Modified schema with appended description
 */
function appendDescriptionHint(schema, hint) {
    if (!schema || typeof schema !== 'object') return schema;
    const result = { ...schema };
    if (result.description === hint || result.description?.includes(`(${hint})`)) {
        return result; // hint already present (pipeline phases recurse)
    }
    result.description = result.description
        ? `${result.description} (${hint})`
        : hint;
    return result;
}

/**
 * Score a schema option for anyOf/oneOf selection.
 * Higher scores = more preferred schemas.
 *
 * @param {Object} schema - Schema option to score
 * @returns {number} Score (0-3)
 */
function scoreSchemaOption(schema) {
    if (!schema || typeof schema !== 'object') return 0;

    // Score 3: Object types with properties (most informative)
    if (schema.type === 'object' || schema.properties) return 3;

    // Score 2: Array types with items
    if (schema.type === 'array' || schema.items) return 2;

    // Score 1: Any other non-null type
    if (schema.type && schema.type !== 'null') return 1;

    // Score 0: Null or no type
    return 0;
}

/**
 * Resolve internal $ref references by inlining the referenced schema.
 * Supports "#/$defs/Foo", "#/definitions/Foo" and generic JSON pointers
 * into the root document ("#/properties/x"). Sibling keywords next to
 * $ref override the referenced schema. Unresolvable, external or cyclic
 * refs degrade to a description hint instead of losing the property.
 * $defs/definitions blocks are consumed (removed) once resolved.
 */
function resolveRefs(schema, root = schema, seen = new Set()) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(item => resolveRefs(item, root, seen));

    if (typeof schema.$ref === 'string') {
        const ref = schema.$ref;
        const { $ref, $defs, definitions, ...siblings } = schema;
        let target = null;
        if (ref.startsWith('#/') && !seen.has(ref)) {
            target = root;
            for (const rawSegment of ref.slice(2).split('/')) {
                const segment = decodeURIComponent(rawSegment).replace(/~1/g, '/').replace(/~0/g, '~');
                if (!target || typeof target !== 'object' || !(segment in target)) {
                    target = null;
                    break;
                }
                target = target[segment];
            }
        }
        if (target && typeof target === 'object') {
            const resolved = resolveRefs(
                JSON.parse(JSON.stringify(target)),
                root,
                new Set([...seen, ref])
            );
            const merged = { ...resolved, ...siblings };
            // Siblings may themselves contain refs (e.g. in properties).
            return resolveRefs(merged, root, seen);
        }
        const defName = ref.split('/').pop() || 'unknown';
        const hint = `See: ${defName}`;
        return {
            type: siblings.type || 'object',
            ...siblings,
            description: siblings.description ? `${siblings.description} (${hint})` : hint
        };
    }

    const result = {};
    for (const [key, value] of Object.entries(schema)) {
        if (key === '$defs' || key === 'definitions') continue;
        result[key] = resolveRefs(value, root, seen);
    }
    return result;
}

/**
 * Merge all schemas in an allOf array into a single schema.
 * Properties and required arrays are merged; other fields use first occurrence.
 *
 * @param {Object} schema - Schema with potential allOf to merge
 * @returns {Object} Schema with allOf merged
 */
function mergeAllOf(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(mergeAllOf);

    let result = { ...schema };

    // Process allOf if present
    if (Array.isArray(result.allOf) && result.allOf.length > 0) {
        const mergedProperties = {};
        const mergedRequired = new Set();
        const otherFields = {};

        for (const subSchema of result.allOf) {
            if (!subSchema || typeof subSchema !== 'object') continue;

            // Merge properties (later overrides earlier)
            if (subSchema.properties) {
                for (const [key, value] of Object.entries(subSchema.properties)) {
                    mergedProperties[key] = value;
                }
            }

            // Union required arrays
            if (Array.isArray(subSchema.required)) {
                for (const req of subSchema.required) {
                    mergedRequired.add(req);
                }
            }

            // Copy other fields (first occurrence wins)
            for (const [key, value] of Object.entries(subSchema)) {
                if (key !== 'properties' && key !== 'required' && !(key in otherFields)) {
                    otherFields[key] = value;
                }
            }
        }

        // Apply merged content
        delete result.allOf;

        // Merge other fields first (parent takes precedence)
        for (const [key, value] of Object.entries(otherFields)) {
            if (!(key in result)) {
                result[key] = value;
            }
        }

        // Merge properties (allOf properties override parent for same keys)
        if (Object.keys(mergedProperties).length > 0) {
            result.properties = { ...mergedProperties, ...(result.properties || {}) };
        }

        // Merge required
        if (mergedRequired.size > 0) {
            const parentRequired = Array.isArray(result.required) ? result.required : [];
            result.required = [...new Set([...mergedRequired, ...parentRequired])];
        }
    }

    // Recursively process properties
    if (result.properties && typeof result.properties === 'object') {
        const newProps = {};
        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = mergeAllOf(value);
        }
        result.properties = newProps;
    }

    // Recursively process items
    if (result.items) {
        if (Array.isArray(result.items)) {
            result.items = result.items.map(mergeAllOf);
        } else if (typeof result.items === 'object') {
            result.items = mergeAllOf(result.items);
        }
    }

    return result;
}

/**
 * Flatten anyOf/oneOf by selecting the best option based on scoring.
 * Adds type hints to description when multiple types existed.
 *
 * @param {Object} schema - Schema with potential anyOf/oneOf
 * @returns {Object} Flattened schema
 */
function flattenAnyOfOneOf(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(flattenAnyOfOneOf);

    let result = { ...schema };

    // Handle anyOf or oneOf
    for (const unionKey of ['anyOf', 'oneOf']) {
        if (Array.isArray(result[unionKey]) && result[unionKey].length > 0) {
            const options = result[unionKey];

            // Collect type names for hint
            const typeNames = [];
            let bestOption = null;
            let bestScore = -1;

            for (const option of options) {
                if (!option || typeof option !== 'object') continue;

                // Collect type name
                const typeName = option.type || (option.properties ? 'object' : null);
                if (typeName && typeName !== 'null') {
                    typeNames.push(typeName);
                }

                // Score and track best option
                const score = scoreSchemaOption(option);
                if (score > bestScore) {
                    bestScore = score;
                    bestOption = option;
                }
            }

            // Remove the union key
            delete result[unionKey];

            // Merge best option into result
            if (bestOption) {
                // Preserve parent description
                const parentDescription = result.description;

                // Recursively flatten the best option
                const flattenedOption = flattenAnyOfOneOf(bestOption);

                // Merge fields from selected option
                for (const [key, value] of Object.entries(flattenedOption)) {
                    if (key === 'description') {
                        // Merge descriptions if different
                        if (value && value !== parentDescription) {
                            result.description = parentDescription
                                ? `${parentDescription} (${value})`
                                : value;
                        }
                    } else if (!(key in result) || key === 'type' || key === 'properties' || key === 'items') {
                        result[key] = value;
                    }
                }

                // Union of object variants: keep every variant's
                // properties (not just the best-scoring one) so fields
                // from other variants remain callable. Required becomes
                // the intersection — only fields every variant requires.
                const objectOptions = options.filter(o => o && typeof o === 'object'
                    && (o.type === 'object' || o.properties));
                if (objectOptions.length > 1 && result.type === 'object') {
                    const mergedProps = {};
                    for (const option of objectOptions) {
                        for (const [k, v] of Object.entries(option.properties || {})) {
                            if (!(k in mergedProps)) mergedProps[k] = flattenAnyOfOneOf(v);
                        }
                    }
                    result.properties = { ...mergedProps, ...(result.properties || {}) };
                    // Parent properties (already in result) win on conflict;
                    // recompute required as variant intersection unless the
                    // parent declared its own.
                    if (!Array.isArray(schema.required)) {
                        let required = null;
                        for (const option of objectOptions) {
                            const req = new Set(Array.isArray(option.required) ? option.required : []);
                            required = required === null ? req : new Set([...required].filter(r => req.has(r)));
                        }
                        if (required && required.size > 0) result.required = [...required];
                        else delete result.required;
                    }
                    result = appendDescriptionHint(result, `One of ${objectOptions.length} object variants`);
                }

                // Union of same-type enum variants: merge the values.
                const enumOptions = options.filter(o => o && typeof o === 'object' && Array.isArray(o.enum));
                if (enumOptions.length > 1
                    && enumOptions.every(o => !o.type || o.type === result.type)) {
                    result.enum = [...new Set(enumOptions.flatMap(o => o.enum))];
                }

                // Add type hint if multiple types existed
                if (typeNames.length > 1) {
                    const uniqueTypes = [...new Set(typeNames)];
                    if (uniqueTypes.length > 1) {
                        result = appendDescriptionHint(result, `Accepts: ${uniqueTypes.join(' | ')}`);
                    }
                }
            }
        }
    }

    // Recursively process properties
    if (result.properties && typeof result.properties === 'object') {
        const newProps = {};
        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = flattenAnyOfOneOf(value);
        }
        result.properties = newProps;
    }

    // Recursively process items
    if (result.items) {
        if (Array.isArray(result.items)) {
            result.items = result.items.map(flattenAnyOfOneOf);
        } else if (typeof result.items === 'object') {
            result.items = flattenAnyOfOneOf(result.items);
        }
    }

    return result;
}

// ============================================================================
// Enhanced Schema Hints (for preserving semantic information)
// ============================================================================

/**
 * Add hints for enum values (if ≤10 values).
 * This preserves enum information in the description since Gemini
 * may not fully support enums in all cases.
 *
 * @param {Object} schema - Schema to process
 * @returns {Object} Schema with enum hints added to description
 */
function addEnumHints(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(addEnumHints);

    let result = { ...schema };

    // Add enum hint if present and reasonable size
    if (Array.isArray(result.enum) && result.enum.length > 1 && result.enum.length <= 10) {
        const vals = result.enum.map(v => String(v)).join(', ');
        result = appendDescriptionHint(result, `Allowed: ${vals}`);
    }

    // Recursively process properties
    if (result.properties && typeof result.properties === 'object') {
        const newProps = {};
        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = addEnumHints(value);
        }
        result.properties = newProps;
    }

    // Recursively process items
    if (result.items) {
        result.items = Array.isArray(result.items)
            ? result.items.map(addEnumHints)
            : addEnumHints(result.items);
    }

    return result;
}

/**
 * Add hints for additionalProperties: false.
 * This informs the model that extra properties are not allowed.
 *
 * @param {Object} schema - Schema to process
 * @returns {Object} Schema with additionalProperties hints added
 */
function addAdditionalPropertiesHints(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(addAdditionalPropertiesHints);

    let result = { ...schema };

    if (result.additionalProperties === false) {
        result = appendDescriptionHint(result, 'No extra properties allowed');
    }

    // Recursively process properties
    if (result.properties && typeof result.properties === 'object') {
        const newProps = {};
        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = addAdditionalPropertiesHints(value);
        }
        result.properties = newProps;
    }

    // Recursively process items
    if (result.items) {
        result.items = Array.isArray(result.items)
            ? result.items.map(addAdditionalPropertiesHints)
            : addAdditionalPropertiesHints(result.items);
    }

    return result;
}

/**
 * Move unsupported constraints to description hints.
 * This preserves constraint information that would otherwise be lost
 * when we strip unsupported keywords.
 *
 * @param {Object} schema - Schema to process
 * @returns {Object} Schema with constraint hints added to description
 */
function moveConstraintsToDescription(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(moveConstraintsToDescription);

    const CONSTRAINTS = ['minLength', 'maxLength', 'pattern', 'minimum', 'maximum',
                         'minItems', 'maxItems', 'format'];

    let result = { ...schema };

    for (const constraint of CONSTRAINTS) {
        if (result[constraint] !== undefined && typeof result[constraint] !== 'object') {
            result = appendDescriptionHint(result, `${constraint}: ${result[constraint]}`);
        }
    }

    // Recursively process properties
    if (result.properties && typeof result.properties === 'object') {
        const newProps = {};
        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = moveConstraintsToDescription(value);
        }
        result.properties = newProps;
    }

    // Recursively process items
    if (result.items) {
        result.items = Array.isArray(result.items)
            ? result.items.map(moveConstraintsToDescription)
            : moveConstraintsToDescription(result.items);
    }

    return result;
}

/**
 * Flatten array type fields and track nullable properties.
 * Converts { type: ["string", "null"] } to { type: "string" } with nullable hint.
 *
 * @param {Object} schema - Schema to process
 * @param {Set<string>} nullableProps - Set to collect nullable property names (mutated)
 * @param {string} currentPropName - Current property name (for tracking)
 * @returns {Object} Flattened schema
 */
function flattenTypeArrays(schema, nullableProps = null, currentPropName = null) {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(s => flattenTypeArrays(s, nullableProps));

    let result = { ...schema };

    // Handle array type fields
    if (Array.isArray(result.type)) {
        const types = result.type;
        const hasNull = types.includes('null');
        const nonNullTypes = types.filter(t => t !== 'null' && t);

        // Select first non-null type, or 'string' as fallback
        const firstType = nonNullTypes.length > 0 ? nonNullTypes[0] : 'string';
        result.type = firstType;

        // Add hint for multiple types
        if (nonNullTypes.length > 1) {
            result = appendDescriptionHint(result, `Accepts: ${nonNullTypes.join(' | ')}`);
        }

        // Track nullable and add hint
        if (hasNull) {
            result = appendDescriptionHint(result, 'nullable');
            // Track this property as nullable for required array update
            if (nullableProps && currentPropName) {
                nullableProps.add(currentPropName);
            }
        }
    }

    // Recursively process properties, tracking nullable ones
    if (result.properties && typeof result.properties === 'object') {
        const childNullableProps = new Set();
        const newProps = {};

        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = flattenTypeArrays(value, childNullableProps, key);
        }
        result.properties = newProps;

        // Remove nullable properties from required array
        if (Array.isArray(result.required) && childNullableProps.size > 0) {
            result.required = result.required.filter(prop => !childNullableProps.has(prop));
            if (result.required.length === 0) {
                delete result.required;
            }
        }
    }

    // Recursively process items
    if (result.items) {
        if (Array.isArray(result.items)) {
            result.items = result.items.map(item => flattenTypeArrays(item, nullableProps));
        } else if (typeof result.items === 'object') {
            result.items = flattenTypeArrays(result.items, nullableProps);
        }
    }

    return result;
}

/**
 * Infer a JSON Schema type from enum/const values when none is declared.
 */
function inferTypeFromValues(values) {
    if (!Array.isArray(values) || values.length === 0) return null;
    if (values.every(v => typeof v === 'boolean')) return 'boolean';
    if (values.every(v => typeof v === 'number' && Number.isInteger(v))) return 'integer';
    if (values.every(v => typeof v === 'number')) return 'number';
    if (values.every(v => typeof v === 'string')) return 'string';
    return null;
}

/**
 * Sanitize JSON Schema for Antigravity API compatibility.
 * Uses allowlist approach - only permit known-safe JSON Schema features.
 * The allowlist includes anyOf/oneOf/allOf/$ref/$defs/additionalProperties
 * so union, reference and map schemas survive sanitization (cleanSchema
 * normally resolves/flattens them first; sanitizeSchema must not destroy
 * them when used on its own either).
 * Converts "const" to equivalent "enum" for compatibility.
 * Generates placeholder schema for empty tool schemas.
 *
 * Enum/const values keep their native type when the declared type is
 * integer/number/boolean — they are NOT coerced to strings. Only
 * string-typed (or untyped, non-inferable) enums are stringified, which
 * is what Google's TYPE_STRING enum entries require.
 */
export function sanitizeSchema(schema, isRoot = true) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        if (!isRoot) {
            // A nested boolean/missing schema: `true`/missing = anything,
            // `false` = nothing. Approximate with a string schema rather
            // than inventing a mandatory {reason} property.
            return schema === false
                ? { type: 'string', description: 'No value allowed' }
                : { type: 'string' };
        }
        // Empty/missing tool schema - generate placeholder with reason property
        return {
            type: 'object',
            properties: {
                reason: {
                    type: 'string',
                    description: 'Reason for calling this tool'
                }
            },
            required: ['reason']
        };
    }

    const ALLOWED_FIELDS = new Set([
        'type',
        'description',
        'properties',
        'required',
        'items',
        'enum',
        'title',
        'anyOf',
        'oneOf',
        'allOf',
        '$ref',
        '$defs',
        'definitions',
        'additionalProperties',
        'nullable'
    ]);

    const declaredType = typeof schema.type === 'string' ? schema.type.toLowerCase() : null;
    const keepNativeEnum = ['integer', 'number', 'boolean'].includes(declaredType);

    const sanitized = {};

    for (const [key, value] of Object.entries(schema)) {
        if (key === 'const') {
            if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
                sanitized.enum = [keepNativeEnum || typeof value === 'string' ? value : String(value)];
                if (!declaredType && typeof value !== 'string' && keepNativeEnum === false) {
                    // Untyped numeric/boolean const: keep the value native
                    // and let type inference below describe it accurately.
                    sanitized.enum = [value];
                }
            } else {
                Object.assign(sanitized, appendDescriptionHint(sanitized, `Must be: ${JSON.stringify(value)}`));
            }
            continue;
        }

        if (!ALLOWED_FIELDS.has(key)) {
            continue;
        }

        if (key === 'enum' && Array.isArray(value)) {
            sanitized.enum = keepNativeEnum
                ? [...value]
                : value.map(v => (typeof v === 'string' || inferTypeFromValues(value) ? v : String(v)));
            continue;
        }

        if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
            sanitized.properties = {};
            for (const [propKey, propValue] of Object.entries(value)) {
                sanitized.properties[propKey] = sanitizeSchema(propValue, false);
            }
        } else if ((key === '$defs' || key === 'definitions') && value && typeof value === 'object' && !Array.isArray(value)) {
            sanitized[key] = {};
            for (const [defKey, defValue] of Object.entries(value)) {
                sanitized[key][defKey] = sanitizeSchema(defValue, false);
            }
        } else if (key === 'items' && value && typeof value === 'object') {
            sanitized.items = Array.isArray(value)
                ? value.map(item => sanitizeSchema(item, false))
                : sanitizeSchema(value, false);
        } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
            sanitized[key] = value.map(item => sanitizeSchema(item, false));
        } else if (key === 'additionalProperties' && value && typeof value === 'object') {
            // Map type: keep the value schema.
            sanitized.additionalProperties = sanitizeSchema(value, false);
        } else if (key === 'required' && Array.isArray(value)) {
            sanitized.required = value.filter(v => typeof v === 'string');
        } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            sanitized[key] = sanitizeSchema(value, false);
        } else {
            sanitized[key] = value;
        }
    }

    // Ensure we have at least a type — unless a union/ref already defines
    // the shape, or an enum lets us infer it.
    if (!sanitized.type && !sanitized.anyOf && !sanitized.oneOf && !sanitized.allOf && !sanitized.$ref) {
        sanitized.type = inferTypeFromValues(sanitized.enum)
            || (sanitized.properties || sanitized.additionalProperties ? 'object' : 'object');
    }

    // Placeholder only for a truly empty object schema: no properties, no
    // map value schema, no union/ref. A map or union must never gain a
    // mandatory {reason} property.
    const isObjectType = typeof sanitized.type === 'string' && sanitized.type.toLowerCase() === 'object';
    const hasProperties = sanitized.properties && Object.keys(sanitized.properties).length > 0;
    if (isObjectType && !hasProperties
        && sanitized.additionalProperties === undefined
        && !sanitized.description?.includes('No extra properties allowed')
        && !sanitized.anyOf && !sanitized.oneOf && !sanitized.allOf && !sanitized.$ref) {
        const upper = sanitized.type === 'OBJECT';
        sanitized.properties = {
            reason: {
                type: upper ? 'STRING' : 'string',
                description: 'Reason for calling this tool'
            }
        };
        sanitized.required = ['reason'];
    }

    return sanitized;
}

/**
 * Convert JSON Schema type names to Google's Protobuf-style uppercase type names.
 * Google's Generative AI API expects uppercase types: STRING, OBJECT, ARRAY, etc.
 *
 * @param {string} type - JSON Schema type name (lowercase)
 * @returns {string} Google-format type name (uppercase)
 */
function toGoogleType(type) {
    if (!type || typeof type !== 'string') return type;
    const typeMap = {
        'string': 'STRING',
        'number': 'NUMBER',
        'integer': 'INTEGER',
        'boolean': 'BOOLEAN',
        'array': 'ARRAY',
        'object': 'OBJECT',
        'null': 'STRING'  // Fallback for null type
    };
    return typeMap[type.toLowerCase()] || type.toUpperCase();
}

/**
 * Cleans JSON schema for Gemini API compatibility.
 * Uses a multi-phase pipeline matching opencode-antigravity-auth approach.
 *
 * @param {Object} schema - The JSON schema to clean
 * @returns {Object} Cleaned schema safe for Gemini API
 */
export function cleanSchema(schema) {
    if (schema === true) return { type: 'STRING' };
    if (schema === false) return { type: 'STRING', description: 'No value allowed' };
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(cleanSchema);

    // Phase 1: Resolve internal $refs against the root document's
    // $defs/definitions (nested recursion below would lose the root).
    let result = resolveRefs(schema);

    // Phase 1b: Add enum hints (preserves enum info in description)
    result = addEnumHints(result);

    // Phase 1c: Add additionalProperties hints
    result = addAdditionalPropertiesHints(result);

    // Phase 1d: Move constraints to description (before they get stripped)
    result = moveConstraintsToDescription(result);

    // Phase 2a: Merge allOf schemas
    result = mergeAllOf(result);

    // Phase 2b: Flatten anyOf/oneOf
    result = flattenAnyOfOneOf(result);

    // Phase 2c: Flatten type arrays and update required for nullable
    result = flattenTypeArrays(result);

    // Phase 3: Remove unsupported keywords
    const unsupported = [
        'default', '$schema', '$defs',
        'definitions', '$ref', '$id', '$comment', 'title',
        'minLength', 'maxLength', 'pattern', 'format',
        'minItems', 'maxItems', 'examples', 'allOf', 'anyOf', 'oneOf'
    ];

    for (const key of unsupported) {
        delete result[key];
    }

    // additionalProperties: a schema value is a map type and must survive
    // (cleaned in Phase 4). The boolean form is dropped — `false` was
    // already turned into a description hint above, `true` is the default.
    if (typeof result.additionalProperties === 'boolean') {
        delete result.additionalProperties;
    }

    // Check for unsupported 'format' in string types
    if (result.type === 'string' && result.format) {
        const allowed = ['enum', 'date-time'];
        if (!allowed.includes(result.format)) {
            delete result.format;
        }
    }

    // Phase 4: Final cleanup - recursively clean nested schemas and validate required
    const cleanNested = (value) => (
        value && typeof value === 'object' ? cleanSchema(value) : cleanSchema(value === false ? false : true)
    );

    if (result.properties && typeof result.properties === 'object' && !Array.isArray(result.properties)) {
        const newProps = {};
        for (const [key, value] of Object.entries(result.properties)) {
            newProps[key] = cleanNested(value);
        }
        result.properties = newProps;
    }

    if (result.items) {
        result.items = Array.isArray(result.items)
            ? result.items.map(cleanNested)
            : cleanNested(result.items);
    }

    if (result.additionalProperties && typeof result.additionalProperties === 'object') {
        result.additionalProperties = cleanSchema(result.additionalProperties);
    }

    // Infer a missing type from shape/enum before upper-casing.
    if (!result.type) {
        if (result.properties || result.additionalProperties) result.type = 'object';
        else if (result.items) result.type = 'array';
        else if (Array.isArray(result.enum)) result.type = inferTypeFromValues(result.enum) || 'string';
    }

    // Validate that required array only contains properties that exist.
    // For a pure map (additionalProperties without properties) required
    // keys cannot be declared, so drop them rather than emit an invalid
    // schema.
    if (Array.isArray(result.required)) {
        const definedProps = new Set(Object.keys(result.properties || {}));
        result.required = result.required.filter(prop => definedProps.has(prop));
        if (result.required.length === 0) {
            delete result.required;
        }
    }

    // Phase 5: Convert type to Google's uppercase format (STRING, OBJECT, ARRAY, etc.)
    // Only convert at current level - nested types already converted by recursive cleanSchema calls
    if (result.type && typeof result.type === 'string') {
        result.type = toGoogleType(result.type);
    }

    // Phase 6: Google's protobuf-based schema requires every ARRAY type to
    // declare a single object `items` schema. Plain JSON Schema allows this
    // to be omitted (`{ type: 'array' }` = "array of anything"), boolean
    // (`items: true` = "any"), or tuple-form (`items: [...]`) - none of
    // which the Cloud Code API accepts; it rejects the first two with
    // "items: missing field". This runs after the items/properties
    // recursion above (and after Phase 5's type conversion), so it applies
    // at every nesting depth - fixing issue #368 (nested array schemas like
    // `where.items.items` losing their innermost `items`).
    if (result.type === 'ARRAY') {
        if (!result.items || typeof result.items !== 'object') {
            // Missing entirely, or a boolean schema like `items: true`.
            result.items = { type: 'STRING' };
        } else if (Array.isArray(result.items)) {
            // Tuple-form `items: [...]` - Google only supports one items
            // schema, so collapse to the most informative entry.
            let best = null;
            let bestScore = -1;
            for (const option of result.items) {
                const score = scoreSchemaOption(option);
                if (score > bestScore) {
                    bestScore = score;
                    best = option;
                }
            }
            result.items = best || { type: 'STRING' };
        }
    }

    // Phase 7: Google rejects `properties`/`required` on a non-OBJECT schema.
    // These can survive on the current node after anyOf/oneOf flattening
    // picked a non-object option while the parent still carried them.
    if (result.type !== 'OBJECT') {
        delete result.properties;
        delete result.required;
        delete result.additionalProperties;
    }

    return result;
}
