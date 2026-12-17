"""Offline replay of the 8192/384 primary profile, including pre-budget receipts."""

GENERATION = {'think': False, 'options': {'temperature': .2, 'seed': 0, 'num_ctx': 8192, 'num_predict': 384}}


def usage_key(output_sha, row):
    counts = row.get('inputTokens'), row.get('outputTokens')
    if any(type(count) is not int or count <= 0 for count in counts):
        raise ValueError('Invalid primary token count')
    return output_sha, *counts


def verify_usage(call, generation, *, budgeted):
    if (generation != GENERATION or generation.get('think') is not False
            or any(type(generation['options'][key]) is not int for key in ('num_ctx', 'num_predict', 'seed'))):
        raise ValueError('Unexpected primary generation profile')
    inputs, outputs = call.get('inputTokens'), call.get('outputTokens')
    options = generation['options']
    limit = options['num_predict']
    if type(inputs) is not int or not 0 < inputs <= options['num_ctx'] - limit:
        raise ValueError('Primary input exceeds reserved context')
    if type(outputs) is not int or not 0 < outputs <= limit:
        raise ValueError('Primary output exceeds decode limit')
    if budgeted:
        if type(call.get('maxTokens')) is not int or call['maxTokens'] != limit:
            raise ValueError('Worker reserve missing or changed')
    elif 'maxTokens' in call:
        raise ValueError('Unexpected worker reserve on legacy or direct request')
