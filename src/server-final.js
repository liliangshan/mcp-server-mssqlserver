const sql = require('mssql');
const fs = require('fs');
const path = require('path');

// In-memory log storage
const operationLogs = [];
const MAX_LOGS = 1000;

// Get log directory and filename
const getLogConfig = () => {
  const logDir = process.env.MCP_LOG_DIR || './logs';
  const logFile = process.env.MCP_LOG_FILE || 'mcp-mssqlserver.log';
  return {
    dir: logDir,
    file: logFile,
    fullPath: path.join(logDir, logFile)
  };
};

// Ensure log directory exists
const ensureLogDir = () => {
  const { dir } = getLogConfig();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
};

// Log recording function - record all requests and responses
const logRequest = (method, params, result, error = null) => {
  const logEntry = {
    id: Date.now(),
    method,
    params: JSON.stringify(params),
    result: result ? JSON.stringify(result) : null,
    error: error ? error.toString() : null,
    created_at: new Date().toISOString()
  };

  operationLogs.unshift(logEntry);
  if (operationLogs.length > MAX_LOGS) {
    operationLogs.splice(MAX_LOGS);
  }

  // Record request and response data
  const logLine = `${logEntry.created_at} | ${method} | ${logEntry.params} | ${error || 'SUCCESS'} | RESPONSE: ${logEntry.result || 'null'}\n`;

  try {
    ensureLogDir();
    const { fullPath } = getLogConfig();
    fs.appendFileSync(fullPath, logLine, 'utf8');
  } catch (err) {
    console.error('Failed to write log file:', err.message);
  }
};

// SQL operation log recording function
const logSqlOperation = (sql, result, error = null) => {
  const logEntry = {
    id: Date.now(),
    sql,
    result: result ? JSON.stringify(result) : null,
    error: error ? error.toString() : null,
    created_at: new Date().toISOString()
  };

  const logLine = `${logEntry.created_at} | SQL: ${sql} | ${error || 'SUCCESS'}\n`;

  try {
    ensureLogDir();
    const { fullPath } = getLogConfig();
    fs.appendFileSync(fullPath, logLine, 'utf8');
  } catch (err) {
    console.error('Failed to write log file:', err.message);
  }
};

// MSSQL Server connection configuration
const getDbConfig = () => ({
  server: process.env.MSSQL_SERVER || 'localhost',
  port: process.env.MSSQL_PORT ? parseInt(process.env.MSSQL_PORT) : 1433,
  user: process.env.MSSQL_USER || 'sa',
  password: process.env.MSSQL_PASSWORD || '',
  database: process.env.MSSQL_DATABASE || '',
  schema: process.env.MSSQL_SCHEMA || 'dbo', // 默认架构
  options: {
    encrypt: process.env.MSSQL_ENCRYPT === 'true',
    trustServerCertificate: process.env.MSSQL_TRUST_SERVER_CERTIFICATE === 'true',
    enableArithAbort: true,
    requestTimeout: 60000,
    connectionTimeout: 60000
  }
});

const ALLOW_DDL = process.env.ALLOW_DDL === 'true';
const ALLOW_DROP = process.env.ALLOW_DROP === 'true';
const ALLOW_DELETE = process.env.ALLOW_DELETE === 'true';

// 启动日志
logRequest('server_startup', {
  time: new Date().toISOString(),
  environment: { ALLOW_DDL, ALLOW_DROP, ALLOW_DELETE },
  database: `${process.env.MSSQL_SERVER || 'localhost'}:${process.env.MSSQL_PORT || '1433'}`,
  user: process.env.MSSQL_USER || 'sa',
  databaseName: process.env.MSSQL_DATABASE || 'default',
  schema: process.env.MSSQL_SCHEMA || 'dbo',
  startedVia: process.argv[1]
}, { status: 'starting' }, null);

// Final MCP Server
class FinalMCPServer {
  constructor() {
    this.name = 'mssqlserver-mcp-server';
    this.version = '1.0.0';
    this.initialized = false;
    this.connectionPool = null;
    this.keepAliveInterval = null;
    this.healthCheckInterval = null;
    this.restartCount = 0;
    this.maxRestarts = 5;
  }

  // Execute SQL query
  async sql_query(params) {
    const { sql } = params;

    if (!sql || typeof sql !== 'string') {
      throw new Error('Missing sql parameter');
    }

    const sqlTrimmed = sql.trim();
    
    // 自动添加架构前缀（如果SQL中没有指定架构）
    let processedSql = sqlTrimmed;
    const defaultSchema = getDbConfig().schema;
    
    logRequest('schema_processing', {
      originalSql: sqlTrimmed,
      defaultSchema: defaultSchema
    }, { status: 'started' }, null);
    
    // 检查 DDL 操作并自动添加架构
    if (/^(create|alter|truncate|rename|comment)\s/i.test(sqlTrimmed)) {
      if (!ALLOW_DDL) {
        throw new Error('DDL operations are not allowed');
      }
      
      // 为 CREATE TABLE 自动添加架构前缀
      if (/^create\s+table\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^create\s+table\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i,
          `CREATE TABLE [${defaultSchema}].[$1] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'CREATE TABLE',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
      
      // 为 ALTER TABLE 自动添加架构前缀
      if (/^alter\s+table\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^alter\s+table\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i,
          `ALTER TABLE [${defaultSchema}].[$1] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'ALTER TABLE',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
    }
    
    // 为 DROP 操作自动添加架构前缀
    if (/^drop\s+table\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s|$|;)/i.test(sqlTrimmed)) {
      processedSql = sqlTrimmed.replace(
        /^drop\s+table\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s|$|;)/i,
        `DROP TABLE [${defaultSchema}].[$1] `
      );
      logRequest('schema_auto_prefix', {
        operation: 'DROP TABLE',
        schema: defaultSchema
      }, { status: 'applied' }, null);
    }
    
    // 为 DML 操作（INSERT、UPDATE、DELETE、SELECT）自动添加架构前缀
    if (/^(insert|update|delete|select)\s/i.test(sqlTrimmed)) {
      // 处理 INSERT INTO table_name
      if (/^insert\s+into\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^insert\s+into\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i,
          `INSERT INTO [${defaultSchema}].[$1] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'INSERT',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
      
      // 处理 UPDATE table_name
      if (/^update\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^update\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i,
          `UPDATE [${defaultSchema}].[$1] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'UPDATE',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
      
      // 处理 DELETE FROM table_name
      if (/^delete\s+from\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^delete\s+from\s+([a-zA-Z_][a-zA-Z0-9_]*)\s/i,
          `DELETE FROM [${defaultSchema}].[$1] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'DELETE',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
      
      // 处理 SELECT ... FROM table_name (改进正则表达式)
      if (/^select\s+(.+?)\s+from\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s|$|;)/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^select\s+(.+?)\s+from\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s|$|;)/i,
          `SELECT $1 FROM [${defaultSchema}].[$2] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'SELECT',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
      
      // 处理 SELECT * FROM table_name (改进正则表达式)
      if (/^select\s+\*\s+from\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s|$|;)/i.test(sqlTrimmed)) {
        processedSql = sqlTrimmed.replace(
          /^select\s+\*\s+from\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s|$|;)/i,
          `SELECT * FROM [${defaultSchema}].[$1] `
        );
        logRequest('schema_auto_prefix', {
          operation: 'SELECT *',
          schema: defaultSchema
        }, { status: 'applied' }, null);
      }
    }
    
    // Check DROP operations (在架构处理之后检查权限)
    const dropRegex = /^drop\s/i;
    if (dropRegex.test(sqlTrimmed) && !ALLOW_DROP) {
      throw new Error('DROP operations are not allowed');
    }
    
    // Check DELETE operations
    const deleteRegex = /^delete\s/i;
    if (deleteRegex.test(sqlTrimmed) && !ALLOW_DELETE) {
      throw new Error('DELETE operations are not allowed');
    }
    
    logRequest('schema_processing', {
      finalSql: processedSql
    }, { status: 'completed' }, null);

    // Ensure connection pool is available
    await this.ensureConnectionPool();

    let conn;
    try {
      // Get connection from pool
      conn = await this.connectionPool.connect();
      const result = await conn.request().query(processedSql);

      // 添加调试日志
      logRequest('sql_execution', {
        originalSql: sql,
        processedSql: processedSql,
        resultInfo: {
          hasRecordset: !!result.recordset,
          recordsetType: typeof result.recordset,
          recordsetLength: result.recordset ? result.recordset.length : 'undefined',
          hasRowsAffected: !!result.rowsAffected,
          rowsAffectedType: typeof result.rowsAffected,
          rowsAffectedLength: result.rowsAffected ? result.rowsAffected.length : 'undefined'
        }
      }, { status: 'success' }, null);

      logSqlOperation(processedSql, result);

      // 安全地处理结果，确保 recordset 存在
      const recordset = result.recordset || [];
      const rowsAffected = result.rowsAffected || [0];

      return {
        result: recordset,
        affectedRows: rowsAffected.length > 0 ? rowsAffected[0] : 0,
        insertId: null, // MSSQL doesn't have insertId like MySQL
        rowCount: recordset.length
      };
    } catch (err) {
      logSqlOperation(sql, null, err.message);
      console.error(`SQL Error Details:`, {
        message: err.message,
        stack: err.stack,
        sql: sql
      });
      throw new Error(`SQL execution error: ${err.message}`);
    } finally {
      if (conn) conn.close();
    }
  }

  // Get database information
  async get_database_info(params) {
    // Ensure connection pool is available
    await this.ensureConnectionPool();
    
    let conn;
    try {
      // Get connection from pool
      conn = await this.connectionPool.connect();
      
      // Get databases
      const databasesResult = await conn.request().query(`
        SELECT name FROM sys.databases 
        WHERE database_id > 4 
        ORDER BY name
      `);
      
      // Get tables from current database
      const tablesResult = await conn.request().query(`
        SELECT TABLE_NAME as name 
        FROM INFORMATION_SCHEMA.TABLES 
        WHERE TABLE_TYPE = 'BASE TABLE'
        ORDER BY TABLE_NAME
      `);

      // 安全地处理结果，确保 recordset 存在
      const databases = (databasesResult.recordset || []).map(db => db.name);
      const tables = (tablesResult.recordset || []).map(table => table.name);

      return {
        databases: databases,
        tables: tables,
        config: {
          server: getDbConfig().server,
          port: getDbConfig().port,
          database: getDbConfig().database,
          schema: getDbConfig().schema,
          allowDDL: ALLOW_DDL,
          allowDrop: ALLOW_DROP,
          allowDelete: ALLOW_DELETE,
        }
      };
    } catch (err) {
      throw new Error(`Failed to get database information: ${err.message}`);
    } finally {
      if (conn) conn.close();
    }
  }

  // Get operation logs
  async get_operation_logs(params) {
    const { limit = 50, offset = 0 } = params || {};

    // Validate parameters
    if (typeof limit !== 'number' || limit < 1 || limit > 1000) {
      throw new Error('limit parameter must be between 1-1000');
    }

    if (typeof offset !== 'number' || offset < 0) {
      throw new Error('offset parameter must be greater than or equal to 0');
    }

    // Return logs from memory
    const logs = operationLogs.slice(offset, offset + limit);

    return {
      logs: logs,
      total: operationLogs.length,
      limit: limit,
      offset: offset,
      hasMore: offset + limit < operationLogs.length
    };
  }

  // Check permissions for DDL, DROP, DELETE operations
  async check_permissions(params) {
    // Get environment variable configurations
    const allowDDL = process.env.ALLOW_DDL === 'true';
    const allowDrop = process.env.ALLOW_DROP === 'true';
    const allowDelete = process.env.ALLOW_DELETE === 'true';

          return {
        allowDDL: allowDDL,
        allowDrop: allowDrop,
        allowDelete: allowDelete,
        config: {
          server: getDbConfig().server,
          port: getDbConfig().port,
          database: getDbConfig().database,
          schema: getDbConfig().schema,
          user: getDbConfig().user
        },
        environmentVariables: {
          ALLOW_DDL: allowDDL,
          ALLOW_DROP: allowDrop,
          ALLOW_DELETE: allowDelete,
          MSSQL_SCHEMA: getDbConfig().schema
        }
      };
  }

  // Close connection pool
  async closeConnectionPool() {
    if (this.connectionPool) {
      try {
        await this.connectionPool.close();
        console.error('Database connection pool closed');
        logRequest('connection_pool_closed', {}, { status: 'closed' }, null);
      } catch (err) {
        console.error('Failed to close database connection pool:', err.message);
        logRequest('connection_pool_close_error', { error: err.message }, null, err.message);
      }
    }
  }

  // Check connection pool health
  async checkConnectionPoolHealth() {
    if (!this.connectionPool) {
      return false;
    }
    
    try {
      const conn = await this.connectionPool.connect();
      await conn.request().query('SELECT 1');
      conn.close();
      return true;
    } catch (err) {
      console.error('Connection pool health check failed:', err.message);
      return false;
    }
  }

  // Recreate connection pool if needed
  async ensureConnectionPool() {
    if (!this.connectionPool || !(await this.checkConnectionPoolHealth())) {
      console.error('Recreating database connection pool...');
      await this.closeConnectionPool();
      
      try {
        this.connectionPool = new sql.ConnectionPool({
          ...getDbConfig(),
          max: 10,
          min: 0,
          idleTimeoutMillis: 30000
        });
        
        // Test connection pool
        const testConn = await this.connectionPool.connect();
        await testConn.request().query('SELECT 1');
        testConn.close();
        
        logRequest('connection_pool', {
          action: 'recreated'
        }, { status: 'success' }, null);
        logRequest('connection_pool_recreated', { 
          server: getDbConfig().server,
          port: getDbConfig().port,
          database: getDbConfig().database
        }, { status: 'success' }, null);
      } catch (err) {
        console.error('Failed to recreate database connection pool:', err.message);
        logRequest('connection_pool_recreate_error', { error: err.message }, null, err.message);
        throw err;
      }
    }
  }

  // Handle JSON-RPC requests
  async handleRequest(request) {
    try {
      const { jsonrpc, id, method, params } = request;

      if (jsonrpc !== '2.0') {
        logRequest('Unsupported JSON-RPC version', { jsonrpc }, null, 'Unsupported JSON-RPC version');
        throw new Error('Unsupported JSON-RPC version');
      }

      let result = null;
      let error = null;

      try {
        if (method === 'initialize') {
          // If already initialized, return success but don't re-initialize
          if (!this.initialized) {
            this.initialized = true;
            
            // Record actual client information
            const clientInfo = params?.clientInfo || {};
            logRequest('initialize', { 
              protocolVersion: params?.protocolVersion || '2025-06-18', 
              capabilities: params?.capabilities || {}, 
              clientInfo: clientInfo 
            }, null, null);
          }
          
          // Build server capabilities to match client capabilities
          const serverCapabilities = {
            tools: {
              listChanged: false
            }
          };
          
          // If client supports prompts, we also support it
          if (params?.capabilities?.prompts) {
            serverCapabilities.prompts = {
              listChanged: false
            };
          }
          
          // If client supports resources, we also support it
          if (params?.capabilities?.resources) {
            serverCapabilities.resources = {
              listChanged: false
            };
          }
          
          // If client supports logging, we also support it
          if (params?.capabilities?.logging) {
            serverCapabilities.logging = {
              listChanged: false
            };
          }
          
          // If client supports roots, we also support it
          if (params?.capabilities?.roots) {
            serverCapabilities.roots = {
              listChanged: false
            };
          }
          
          result = {
            protocolVersion: params?.protocolVersion || '2025-06-18',
            capabilities: serverCapabilities,
            serverInfo: {
              name: this.name,
              version: this.version
            }
          };
        } else if (method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'sql_query',
                description: 'Execute SQL query, supports DDL and DML operations',
                inputSchema: {
                  type: 'object',
                  properties: {
                    sql: {
                      type: 'string',
                      description: 'SQL statement to execute'
                    }
                  },
                  required: ['sql']
                }
              },
              {
                name: 'get_database_info',
                description: 'Get database information, including database list, table list and configuration information',
                inputSchema: {
                  type: 'object',
                  properties: {}
                }
              },
              {
                name: 'get_operation_logs',
                description: 'Get operation logs',
                inputSchema: {
                  type: 'object',
                  properties: {
                    limit: {
                      type: 'number',
                      description: 'Limit count, default 50'
                    },
                    offset: {
                      type: 'number',
                      description: 'Offset, default 0'
                    }
                  }
                }
              },
              {
                name: 'check_permissions',
                description: 'Check database permissions for DDL, DROP, DELETE and other operations',
                inputSchema: {
                  type: 'object',
                  properties: {}
                }
              },
            ],
            environment: {
              ALLOW_DDL: ALLOW_DDL,
              ALLOW_DROP: ALLOW_DROP,
              ALLOW_DELETE: ALLOW_DELETE,
              MSSQL_SERVER: process.env.MSSQL_SERVER || 'localhost',
              MSSQL_PORT: process.env.MSSQL_PORT || '1433',
              MSSQL_USER: process.env.MSSQL_USER || 'sa',
              MSSQL_DATABASE: process.env.MSSQL_DATABASE || '',
              MSSQL_SCHEMA: process.env.MSSQL_SCHEMA || 'dbo',
              serverInfo: {
                name: this.name,
                version: this.version
              }
            }
          };
        } else if (method === 'prompts/list') {
          // Return empty prompts list since we don't provide prompts functionality
          result = {
            prompts: []
          };
        } else if (method === 'prompts/call') {
          // Handle prompts call, but we don't provide prompts functionality
          result = {
            messages: [
              {
                role: 'assistant',
                content: [
                  {
                    type: 'text',
                    text: 'Unsupported prompts call'
                  }
                ]
              }
            ]
          };
        } else if (method === 'resources/list') {
          // Return empty resources list since we don't provide resources functionality
          result = {
            resources: []
          };
        } else if (method === 'resources/read') {
          // Handle resources read, but we don't provide resources functionality
          result = {
            contents: [
              {
                uri: 'error://unsupported',
                text: 'Unsupported resources read'
              }
            ]
          };
        } else if (method === 'logging/list') {
          // Return empty logging list since we don't provide logging functionality
          result = {
            logs: []
          };
        } else if (method === 'logging/read') {
          // Handle logging read, but we don't provide logging functionality
          result = {
            contents: [
              {
                uri: 'error://unsupported',
                text: 'Unsupported logging read'
              }
            ]
          };
        } else if (method === 'roots/list') {
          // Return empty roots list since we don't provide roots functionality
          result = {
            roots: []
          };
        } else if (method === 'roots/read') {
          // Handle roots read, but we don't provide roots functionality
          result = {
            contents: [
              {
                uri: 'error://unsupported',
                text: 'Unsupported roots read'
              }
            ]
          };
        } else if (method === 'tools/call') {
          const { name, arguments: args } = params || {};

          if (!name) {
            throw new Error('Missing tool name');
          }

          // Check if method exists
          if (!this[name]) {
            throw new Error(`Unknown tool: ${name}`);
          }

          result = await this[name](args || {});

          // Tool call results need to be wrapped in content
          result = {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result, null, 2)
              }
            ]
          };
        } else if (method === 'ping') {
          logRequest('ping', {}, { status: 'pong' }, null);
          result = { pong: true };
        } else if (method === 'shutdown') {
          // Handle shutdown request
          result = null;
          // Close connection pool
          await this.closeConnectionPool();
          // Delay exit to give client time to process response
          setTimeout(() => {
            process.exit(0);
          }, 100);
        } else if (method === 'notifications/initialized') {
          // Handle initialization notification - this is a standard notification in MCP protocol
          
          // Create database connection pool
          try {
            this.connectionPool = new sql.ConnectionPool({
              ...getDbConfig(),
              max: 10,
              min: 0,
              idleTimeoutMillis: 30000
            });
            
            // Test connection pool
            const testConn = await this.connectionPool.connect();
            await testConn.request().query('SELECT 1');
            testConn.close();
            
            logRequest('connection_pool', {
          action: 'created'
        }, { status: 'success' }, null);
            logRequest('connection_pool_created', { 
              server: getDbConfig().server,
              port: getDbConfig().port,
              database: getDbConfig().database,
              max: 10
            }, { status: 'success' }, null);
          } catch (err) {
            console.error('Failed to create database connection pool:', err.message);
            logRequest('connection_pool_error', { 
              error: err.message 
            }, null, err.message);
          }
        } else if (method === 'notifications/exit') {
          // Handle exit notification
          result = null;
          // Close connection pool
          await this.closeConnectionPool();
          process.exit(0);
        } else {
          throw new Error(`Unknown method: ${method}`);
        }
      } catch (err) {
        error = err.message;
        throw err;
      } finally {
        // Record all requests to log, ensure parameters are not undefined
        const safeParams = params || {};
        logRequest(method, safeParams, result, error);
      }

      // For notification methods, no response is needed
      if (method === 'notifications/initialized' || method === 'notifications/exit') {
        return null;
      }
      
      // shutdown method needs to return response
      if (method === 'shutdown') {
        return {
          jsonrpc: '2.0',
          id,
          result: null
        };
      }

      // Ensure all methods return correct response format
      return {
        jsonrpc: '2.0',
        id,
        result
      };
    } catch (error) {
      // Use standard MCP error codes
      let errorCode = -32603; // Internal error
      let errorMessage = error.message;
      
      if (error.message.includes('Server not initialized')) {
        errorCode = -32002; // Server not initialized
      } else if (error.message.includes('Unknown method')) {
        errorCode = -32601; // Method not found
      } else if (error.message.includes('Unsupported JSON-RPC version')) {
        errorCode = -32600; // Invalid Request
      }
      logRequest('error', { error: error.message, stack: error.stack }, null, error.message);
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: errorCode,
          message: errorMessage
        }
      };
    }
  }

  // Start server
  async start() {
    logRequest('server_status', {}, { status: 'started' }, null);

    // Display log configuration
    const logConfig = getLogConfig();
    logRequest('log_config', {
      logDir: logConfig.dir,
      logFile: logConfig.fullPath
    }, { status: 'configured' }, null);

    // Listen to stdin
    process.stdin.setEncoding('utf8');

    process.stdin.on('data', async (data) => {
      try {
        const lines = data.toString().trim().split('\n');

        for (const line of lines) {
          if (line.trim()) {
            try {
              const request = JSON.parse(line);
              const response = await this.handleRequest(request);
              if (response) {
                console.log(JSON.stringify(response));
              }
            } catch (requestError) {
              console.error('Error processing individual request:', requestError.message);
              // Send error response instead of crashing the entire server
              const errorResponse = {
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32603,
                  message: `Internal error: ${requestError.message}`
                }
              };
              console.log(JSON.stringify(errorResponse));
            }
          }
        }
      } catch (error) {
        console.error('Error processing data:', error.message);
        // Log error but don't exit server
        logRequest('data_processing_error', { error: error.message }, null, error.message);
      }
    });

    // Handle process signals
    process.on('SIGTERM', async () => {
      console.error('Received SIGTERM signal, shutting down server...');
      logRequest('SIGTERM', { signal: 'SIGTERM' }, { status: 'shutting_down' }, null);
      await this.closeConnectionPool();
      process.exit(0);
    });

    process.on('SIGINT', async () => {
      console.error('Received SIGINT signal, shutting down server...');
      logRequest('SIGINT', { signal: 'SIGINT' }, { status: 'shutting_down' }, null);
      await this.closeConnectionPool();
      process.exit(0);
    });

    // Handle uncaught exceptions
    process.on('uncaughtException', (error) => {
      console.error('Uncaught exception:', error);
      logRequest('uncaughtException', { error: error.message, stack: error.stack }, null, error.message);
      process.exit(1);
    });

    process.on('unhandledRejection', (reason, promise) => {
      console.error('Unhandled Promise rejection:', reason);
      logRequest('unhandledRejection', { reason: reason.toString(), promise: promise.toString() }, null, reason.toString());
      process.exit(1);
    });

    // Record server startup
    logRequest('server_start', {
      name: this.name,
      version: this.version,
      logDir: logConfig.dir,
      logFile: logConfig.fullPath
    }, { status: 'started' }, null);

    // Start periodic health checks
    this.startHealthCheck();
  }

  // Periodic health check
  startHealthCheck() {
    // Check connection pool health every 5 minutes
    setInterval(async () => {
      try {
        if (this.connectionPool) {
          const isHealthy = await this.checkConnectionPoolHealth();
          if (!isHealthy) {
            console.error('Connection pool unhealthy, attempting to recreate...');
            await this.ensureConnectionPool();
          }
        }
      } catch (err) {
        console.error('Health check failed:', err.message);
        logRequest('health_check_error', { error: err.message }, null, err.message);
      }
    }, 5 * 60 * 1000); // 5分钟
  }
}

// Start server
async function main() {
  logRequest('main', {}, { status: 'starting' }, null);
  const server = new FinalMCPServer();
  await server.start();
  logRequest('main', {}, { status: 'started' }, null);
}

main().catch(error => {
  console.error(error);
  // Write to log
  logRequest('main', { error: error.message, stack: error.stack }, null, error.message);
  process.exit(1);
});
