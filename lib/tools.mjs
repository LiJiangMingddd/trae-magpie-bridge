export const BASE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'LS',
      description: 'List files and directories at the given path. Use this to explore the project structure.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path of the directory to list. Defaults to the workspace folder.' },
          ignore: { type: 'array', items: { type: 'string' }, description: 'Optional glob patterns to ignore.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Read',
      description: 'Read a file from the local filesystem. Returns the file content with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path of the file to read.' },
          offset: { type: 'integer', description: 'Zero-based line offset to start reading from.' },
          limit: { type: 'integer', description: 'Maximum number of lines to read.' },
        },
        required: ['file_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Glob',
      description: 'Fast file pattern matching. Returns file paths matching a glob pattern, sorted by modification time.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern, e.g. "**/*.java" or "src/**/*.ts".' },
          path: { type: 'string', description: 'Directory to search in. Defaults to the workspace folder.' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Grep',
      description: 'Search file contents using regular expressions (ripgrep).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression pattern to search for.' },
          path: { type: 'string', description: 'File or directory to search in. Defaults to the workspace folder.' },
          glob: { type: 'string', description: 'Glob pattern to filter files, e.g. "*.java".' },
          type: { type: 'string', description: 'File type to search, e.g. java, ts, py.' },
          output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'Output format. Defaults to files_with_matches.' },
          '-i': { type: 'boolean', description: 'Case insensitive search.' },
          '-n': { type: 'boolean', description: 'Show line numbers.' },
          '-A': { type: 'integer', description: 'Lines to show after each match.' },
          '-B': { type: 'integer', description: 'Lines to show before each match.' },
          '-C': { type: 'integer', description: 'Lines to show around each match.' },
          head_limit: { type: 'integer', description: 'Limit the number of output lines.' },
          offset: { type: 'integer', description: 'Skip the first N output lines.' },
          multiline: { type: 'boolean', description: 'Enable multiline matching.' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Write',
      description: 'Write content to a file. Creates the file if it does not exist, or overwrites it if it does. Parent directories are created as needed.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path of the file to write.' },
          content: { type: 'string', description: 'The full content to write to the file.' },
        },
        required: ['file_path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Edit',
      description: 'Edit a file by replacing an exact string old_string with new_string. The old_string must match exactly and uniquely unless replace_all is true.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path of the file to edit.' },
          old_string: { type: 'string', description: 'The exact text to replace.' },
          new_string: { type: 'string', description: 'The replacement text.' },
          replace_all: { type: 'boolean', description: 'Replace all occurrences of old_string. Defaults to false.' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'MultiEdit',
      description: 'Apply multiple exact-string edits to the same file in one call.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path of the file to edit.' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                old_string: { type: 'string' },
                new_string: { type: 'string' },
                replace_all: { type: 'boolean' },
              },
              required: ['old_string', 'new_string'],
            },
          },
        },
        required: ['file_path', 'edits'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Shell',
      description: 'Run a shell command on the user machine (Windows, default shell PowerShell). Use for builds, tests, git, etc. Prefer non-interactive commands.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line to execute.' },
          working_directory: { type: 'string', description: 'Directory to run the command in. Defaults to the workspace folder.' },
          run_in_background: { type: 'boolean', description: 'Run the command in the background.' },
          timeout: { type: 'integer', description: 'Timeout in milliseconds.' },
          description: { type: 'string', description: 'Short description of what this command does.' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'RunCommand',
      description: 'Run a command in the workspace terminal and wait for its output.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line to execute.' },
          cwd: { type: 'string', description: 'Working directory. Defaults to the workspace folder.' },
          timeout: { type: 'integer', description: 'Timeout in milliseconds.' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'WebSearch',
      description: 'Search the web for up-to-date information.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query.' },
          num: { type: 'integer', description: 'Number of results to return.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'WebFetch',
      description: 'Fetch a web page and extract its content.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to fetch.' },
          prompt: { type: 'string', description: 'What information to extract from the page.' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'TodoWrite',
      description: 'Update the todo list for the current task. Use for multi-step tasks to track progress.',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                priority: { type: 'string', enum: ['high', 'medium', 'low'] },
              },
              required: ['content', 'status'],
            },
          },
        },
        required: ['todos'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: 'Update the current task plan with a list of steps and their statuses.',
      parameters: {
        type: 'object',
        properties: {
          explanation: { type: 'string' },
          plan: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                step: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              },
              required: ['step', 'status'],
            },
          },
        },
        required: ['plan'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_image',
      description: 'View an image file from the local filesystem.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path of the image file.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_mcp',
      description: 'Call a tool exposed by one of the user configured MCP servers. Use the server name, tool name and arguments object.',
      parameters: {
        type: 'object',
        properties: {
          server_name: { type: 'string', description: 'MCP server name, e.g. playwright.' },
          tool_name: { type: 'string', description: 'Tool name on that server.' },
          args: { type: 'object', description: 'Arguments object for the MCP tool.' },
        },
        required: ['server_name', 'tool_name', 'args'],
      },
    },
  },
];

function sanitizeName(s) {
  return String(s).replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function buildTools(mcpToolList = []) {
  const tools = BASE_TOOLS.map((t) => ({ ...t, function: { ...t.function, parameters: t.function.parameters } }));
  const mcpMap = new Map();
  for (const server of mcpToolList || []) {
    const serverName = server.server_name;
    for (const tool of server.tools || []) {
      let fname = `mcp__${sanitizeName(serverName)}__${sanitizeName(tool.name)}`;
      if (fname.length > 64) fname = fname.slice(0, 64);
      let params;
      try {
        params = typeof tool.input_schema === 'string' ? JSON.parse(tool.input_schema) : tool.input_schema;
      } catch {
        params = { type: 'object', properties: {} };
      }
      if (!params || typeof params !== 'object') params = { type: 'object', properties: {} };
      mcpMap.set(fname, { server_name: serverName, tool_name: tool.name });
      tools.push({
        type: 'function',
        function: {
          name: fname,
          description: `[MCP ${serverName}] ${tool.description || tool.full_label || tool.name}`,
          parameters: params,
        },
      });
    }
  }
  return { tools, mcpMap };
}

export function resolveTraeToolCall(fnName, argsString, mcpMap) {
  const mapped = mcpMap.get(fnName);
  if (mapped) {
    let args = {};
    try {
      args = argsString ? JSON.parse(argsString) : {};
    } catch {
      args = {};
    }
    return {
      tool_name: 'run_mcp',
      arguments: JSON.stringify({ server_name: mapped.server_name, tool_name: mapped.tool_name, args }),
    };
  }
  return { tool_name: fnName, arguments: argsString || '{}' };
}
