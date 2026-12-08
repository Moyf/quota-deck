'use strict'

// An inactive template; it is never loaded as a provider until copied into providers.
module.exports = {
  "id": "glm-json",
  "name": "GLM JSON 示例",
  "visible": true,
  "website": "https://www.bigmodel.cn/",
  "auth": {
    "env": "GLM_API_KEY",
    "header": "Authorization"
  },
  "request": {
    "url": "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
  },
  "success": {
    "path": [
      "success"
    ],
    "equals": true
  },
  "slots": [
    {
      "id": "primary",
      "label": "5h 窗口",
      "used": {
        "path": [
          "data",
          "limits",
          {
            "field": "type",
            "equals": "TOKENS_LIMIT"
          },
          "percentage"
        ],
        "unit": "percent"
      },
      "reset": {
        "path": [
          "data",
          "limits",
          {
            "field": "type",
            "equals": "TOKENS_LIMIT"
          },
          "nextResetTime"
        ],
        "unit": "unix-ms"
      },
      "period": {
        "value": 5,
        "unit": "hours"
      }
    }
  ],
  "plan": {
    "path": [
      "data",
      "level"
    ]
  },
  "details": {
    "path": [
      "data",
      "limits"
    ],
    "typeField": "type",
    "exclude": [
      "TOKENS_LIMIT"
    ],
    "labels": {
      "TIME_LIMIT": "MCP 余额",
      "MCP_LIMIT": "MCP 调用配额"
    },
    "currentField": "currentValue",
    "totalField": "usage",
    "remainingField": "remaining"
  }
}
