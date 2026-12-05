# Examples

This directory contains examples that demonstrate how to use the Typescript SDK.

## Pre-requisites

You should have docker installed or use the dev container in VS Code which has
all the tools you might need.

## Quick Start

1. Copy the `.env.example` file to `.env` and fill in your API key.

2. Start the Inference Gateway locally:

   ```bash
   docker run --rm -p 8080:8080 --env-file .env ghcr.io/inference-gateway/inference-gateway:latest
   ```

3. On another terminal export the provider and the LLM you intent to use:

   ```bash
   export PROVIDER=groq
   export LLM=llama-3.3-70b-versatile
   ```

4. Review the different examples in the specific directories:

   - [List](./list): Demonstrates listing models, MCP tools, and health
     checks.
   - [Chat](./chat): Shows chat completions, streaming responses, multi-turn
     conversations, and function calling.
   - [Messages](./messages): Shows the Anthropic-compatible Messages API with
     streaming events and tool use.
   - [Images](./images): Shows image generation via the OpenAI-compatible
     Images API using `createImage`.
   - [Audio](./audio): Shows text to speech, sound effect generation, video
     scoring and music composition using `createSpeech`, `createSFX` and
     `createMusic`.
   - [Transcriptions](./transcriptions): Shows speech to text with the local
     whisper engine using `createTranscription`.
   - [Decisions](./decisions): Shows the OpenAI Decisions API relay using
     `createDecision`.
   - [MCP](./mcp): Illustrates Model Context Protocol integration with file
     operations, web scraping, and multi-tool conversations using Docker
     Compose.

## Examples Overview

### [List Example](./list)

**Purpose**: Explore available models and MCP tools across providers

**Features**:

- List all available models across providers
- Filter models by specific provider
- Discover MCP tools and their schemas via `client.mcpJsonRpc` (`tools/list`)
- Health check validation

**Best for**: Understanding what's available in your Inference Gateway setup

### [Chat Example](./chat)

**Purpose**: Demonstrate various chat completion patterns

**Features**:

- Simple request/response chat completions
- Real-time streaming responses
- Multi-turn conversation handling
- Function/tool calling with AI models

**Best for**: Building chat applications and understanding different
interaction patterns

### [Messages Example](./messages)

**Purpose**: Use the Anthropic-compatible Messages API

**Features**:

- Simple request/response messages with a system prompt
- Real-time streaming with typed stream events
- Tool use with `tool_use` content blocks

**Best for**: Applications built around the Anthropic Messages format

### [Images Example](./images)

**Purpose**: Generate images via the OpenAI-compatible Images API

**Features**:

- Image generation with `createImage`
- Selecting size and number of images
- Handling `url` vs `b64_json` responses

**Best for**: Applications that generate images through the gateway

### [Audio Example](./audio)

**Purpose**: Generate audio via the gateway's audio endpoints

**Features**:

- Text to speech with `createSpeech` and a built-in voice
- Sound effect generation with `createSFX` from a text prompt
- Video scoring with the `video` field and `output` track selection
- Music composition with `createMusic`
- Writing the returned `Blob`s to audio files

**Best for**: Applications that synthesize speech, effects or soundtracks
through the gateway

### [Decisions Example](./decisions)

**Purpose**: Ask structured questions about an input via the OpenAI Decisions API

**Features**:

- Predicate questions with `createDecision`
- Reading structured `answers` and `usage`

**Best for**: Classification and moderation style checks through the gateway

### [MCP Example](./mcp)

**Purpose**: Showcase Model Context Protocol integration

**Features**:

- Docker Compose orchestration of MCP servers
- File system operations via MCP tools
- Web content fetching and search simulation
- Multi-tool conversations
- Real-time tool execution streaming

**Best for**: Integrating external tools and services with AI models

## Running Examples

Each example can be run independently:

```bash
# Navigate to any npm-runnable example directory
cd list  # or chat, messages, images, or decisions

# Install dependencies
npm install

# Run the example
npm start
```

The [MCP example](./mcp) is a Docker Compose stack rather than an npm package

- see [its README](./mcp/README.md) for run instructions.

## Environment Variables

All examples support these environment variables:

- `PROVIDER` - AI provider to use (groq, openai, anthropic, etc.)
- `LLM` - Specific model to use (e.g., meta-llama/llama-3.3-70b-versatile)

Provider-specific API keys should be set in the `.env` file (see `.env.example`).

## Example Combinations

You can combine concepts from different examples:

1. **List + Chat**: Discover available models, then use them for chat
2. **Chat + MCP**: Use function calling with MCP tools for enhanced capabilities
3. **List + MCP**: Explore MCP tools, then integrate them into conversations
