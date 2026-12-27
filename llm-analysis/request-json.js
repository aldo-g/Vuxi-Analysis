// One request whose answer must match a JSON schema
async function requestJSON(client, model, content, schema) {
  const response = await client.messages.create({
    model,
    max_tokens: 16000,
    messages: [{ role: 'user', content }],
    output_config: { format: { type: 'json_schema', schema } },
  });
  // The schema is only guaranteed for a response that finished normally
  if (response.stop_reason !== 'end_turn') throw new Error(`stopped early (${response.stop_reason})`);
  return JSON.parse(response.content.find(block => block.type === 'text').text);
}

const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

module.exports = { requestJSON, object };
