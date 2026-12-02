// generado por test/codex-schema.test.ts (UPDATE_CODEX_SCHEMA=1) desde `codex app-server generate-json-schema` de codex-cli 0.172.0.
// sha256 del recorte: 612fdecf3be2aa4ff301af3ab319edf836c97f8e9a5994e1f075311239a38b14 (va a CODEX_VERIFIED de codex-schema.ts). no se edita a mano.
export const CODEX_SCHEMA_SUBSET: unknown = {
  "format": 1,
  "files": {
    "ClientRequest.json": {
      "methods": {
        "initialize": "InitializeParams",
        "thread/start": "ThreadStartParams",
        "turn/interrupt": "TurnInterruptParams",
        "turn/start": "TurnStartParams"
      }
    },
    "ClientNotification.json": {
      "methods": {
        "initialized": null
      }
    },
    "ServerRequest.json": {
      "methods": {
        "account/chatgptAuthTokens/refresh": "ChatgptAuthTokensRefreshParams",
        "applyPatchApproval": "ApplyPatchApprovalParams",
        "attestation/generate": "AttestationGenerateParams",
        "execCommandApproval": "ExecCommandApprovalParams",
        "item/commandExecution/requestApproval": "CommandExecutionRequestApprovalParams",
        "item/fileChange/requestApproval": "FileChangeRequestApprovalParams",
        "item/permissions/requestApproval": "PermissionsRequestApprovalParams",
        "item/tool/call": "DynamicToolCallParams",
        "item/tool/requestUserInput": "ToolRequestUserInputParams",
        "mcpServer/elicitation/request": "McpServerElicitationRequestParams"
      }
    },
    "ServerNotification.json": {
      "methods": {
        "error": "ErrorNotification",
        "item/completed": "ItemCompletedNotification",
        "item/started": "ItemStartedNotification",
        "thread/started": "ThreadStartedNotification",
        "thread/tokenUsage/updated": "ThreadTokenUsageUpdatedNotification",
        "turn/completed": "TurnCompletedNotification",
        "turn/started": "TurnStartedNotification"
      }
    },
    "v1/InitializeParams.json": {
      "properties": {
        "capabilities": {
          "anyOf": [
            {
              "properties": {
                "experimentalApi": {
                  "default": false,
                  "type": "boolean"
                },
                "explicitGatewayOauth": {
                  "type": "boolean"
                },
                "extensions": {
                  "additionalProperties": true,
                  "type": [
                    "object",
                    "null"
                  ]
                },
                "mcpServerOpenaiFormElicitation": {
                  "type": "boolean"
                },
                "optOutNotificationMethods": {
                  "items": {
                    "type": "string"
                  },
                  "type": [
                    "array",
                    "null"
                  ]
                },
                "requestAttestation": {
                  "default": false,
                  "type": "boolean"
                },
                "requiredHumanApproval": {
                  "type": "boolean"
                }
              },
              "type": "object"
            },
            {
              "type": "null"
            }
          ]
        },
        "clientInfo": {
          "properties": {
            "name": {
              "type": "string"
            },
            "version": {
              "type": "string"
            }
          },
          "required": [
            "name",
            "version"
          ],
          "type": "object"
        }
      },
      "required": [
        "clientInfo"
      ]
    },
    "v1/InitializeResponse.json": {
      "properties": {
        "codexHome": {
          "allOf": [
            {
              "$ref": "#/definitions/AbsolutePathBuf"
            }
          ]
        },
        "userAgent": {
          "type": "string"
        }
      },
      "required": [
        "codexHome",
        "platformFamily",
        "platformOs",
        "userAgent"
      ]
    },
    "v2/ThreadStartParams.json": {
      "properties": {
        "approvalPolicy": {
          "anyOf": [
            {
              "oneOf": [
                {
                  "enum": [
                    "untrusted",
                    "on-request",
                    "never"
                  ],
                  "type": "string"
                },
                {
                  "additionalProperties": false,
                  "properties": {
                    "granular": {
                      "properties": {
                        "mcp_elicitations": {
                          "type": "boolean"
                        },
                        "request_permissions": {
                          "default": false,
                          "type": "boolean"
                        },
                        "rules": {
                          "type": "boolean"
                        },
                        "sandbox_approval": {
                          "type": "boolean"
                        },
                        "skill_approval": {
                          "default": false,
                          "type": "boolean"
                        }
                      },
                      "required": [
                        "mcp_elicitations",
                        "rules",
                        "sandbox_approval"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "granular"
                  ],
                  "type": "object"
                }
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "approvalsReviewer": {
          "anyOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "cwd": {
          "type": [
            "string",
            "null"
          ]
        },
        "ephemeral": {
          "type": [
            "boolean",
            "null"
          ]
        },
        "model": {
          "type": [
            "string",
            "null"
          ]
        },
        "sandbox": {
          "anyOf": [
            {
              "enum": [
                "read-only",
                "workspace-write",
                "danger-full-access"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": []
    },
    "v2/ThreadStartResponse.json": {
      "properties": {
        "approvalPolicy": {
          "oneOf": [
            {
              "enum": [
                "untrusted",
                "on-request",
                "never"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "granular": {
                  "properties": {
                    "mcp_elicitations": {
                      "type": "boolean"
                    },
                    "request_permissions": {
                      "default": false,
                      "type": "boolean"
                    },
                    "rules": {
                      "type": "boolean"
                    },
                    "sandbox_approval": {
                      "type": "boolean"
                    },
                    "skill_approval": {
                      "default": false,
                      "type": "boolean"
                    }
                  },
                  "required": [
                    "mcp_elicitations",
                    "rules",
                    "sandbox_approval"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "granular"
              ],
              "type": "object"
            }
          ]
        },
        "approvalsReviewer": {
          "allOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            }
          ]
        },
        "cwd": {
          "$ref": "#/definitions/AbsolutePathBuf"
        },
        "instructionSources": {
          "default": [],
          "items": {
            "$ref": "#/definitions/LegacyAppPathString"
          },
          "type": "array"
        },
        "model": {
          "type": "string"
        },
        "sandbox": {
          "allOf": [
            {
              "oneOf": [
                {
                  "properties": {
                    "type": {
                      "enum": [
                        "dangerFullAccess"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "readOnly"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "allOf": [
                        {
                          "enum": [
                            "restricted",
                            "enabled"
                          ],
                          "type": "string"
                        }
                      ],
                      "default": "restricted"
                    },
                    "type": {
                      "enum": [
                        "externalSandbox"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "excludeSlashTmp": {
                      "default": false,
                      "type": "boolean"
                    },
                    "excludeTmpdirEnvVar": {
                      "default": false,
                      "type": "boolean"
                    },
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "workspaceWrite"
                      ],
                      "type": "string"
                    },
                    "writableRoots": {
                      "default": [],
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                }
              ]
            }
          ]
        },
        "thread": {
          "$ref": "#/definitions/Thread"
        }
      },
      "required": [
        "approvalPolicy",
        "approvalsReviewer",
        "cwd",
        "model",
        "modelProvider",
        "sandbox",
        "thread"
      ]
    },
    "v2/TurnStartParams.json": {
      "properties": {
        "approvalPolicy": {
          "anyOf": [
            {
              "oneOf": [
                {
                  "enum": [
                    "untrusted",
                    "on-request",
                    "never"
                  ],
                  "type": "string"
                },
                {
                  "additionalProperties": false,
                  "properties": {
                    "granular": {
                      "properties": {
                        "mcp_elicitations": {
                          "type": "boolean"
                        },
                        "request_permissions": {
                          "default": false,
                          "type": "boolean"
                        },
                        "rules": {
                          "type": "boolean"
                        },
                        "sandbox_approval": {
                          "type": "boolean"
                        },
                        "skill_approval": {
                          "default": false,
                          "type": "boolean"
                        }
                      },
                      "required": [
                        "mcp_elicitations",
                        "rules",
                        "sandbox_approval"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "granular"
                  ],
                  "type": "object"
                }
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "approvalsReviewer": {
          "anyOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "cwd": {
          "type": [
            "string",
            "null"
          ]
        },
        "effort": {
          "anyOf": [
            {
              "minLength": 1,
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "input": {
          "items": {
            "oneOf": [
              {
                "properties": {
                  "text": {
                    "type": "string"
                  },
                  "text_elements": {
                    "default": [],
                    "items": {
                      "properties": {
                        "byteRange": {
                          "allOf": [
                            {
                              "properties": {
                                "end": {
                                  "format": "uint",
                                  "minimum": 0,
                                  "type": "integer"
                                },
                                "start": {
                                  "format": "uint",
                                  "minimum": 0,
                                  "type": "integer"
                                }
                              },
                              "required": [
                                "end",
                                "start"
                              ],
                              "type": "object"
                            }
                          ]
                        },
                        "placeholder": {
                          "type": [
                            "string",
                            "null"
                          ]
                        }
                      },
                      "required": [
                        "byteRange"
                      ],
                      "type": "object"
                    },
                    "type": "array"
                  },
                  "type": {
                    "enum": [
                      "text"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "text",
                  "type"
                ],
                "type": "object"
              },
              {
                "anyOf": [
                  {
                    "properties": {
                      "url": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "url"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "fileId": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "fileId"
                    ],
                    "type": "object"
                  }
                ],
                "properties": {
                  "detail": {
                    "anyOf": [
                      {
                        "enum": [
                          "auto",
                          "low",
                          "high",
                          "original"
                        ],
                        "type": "string"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "default": null
                  },
                  "type": {
                    "enum": [
                      "image"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "detail": {
                    "anyOf": [
                      {
                        "enum": [
                          "auto",
                          "low",
                          "high",
                          "original"
                        ],
                        "type": "string"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "default": null
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "localImage"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "anyOf": [
                  {
                    "properties": {
                      "url": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "url"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "fileId": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "fileId"
                    ],
                    "type": "object"
                  }
                ],
                "properties": {
                  "type": {
                    "enum": [
                      "audio"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "localAudio"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "skill"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "name",
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "mention"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "name",
                  "path",
                  "type"
                ],
                "type": "object"
              }
            ]
          },
          "type": "array"
        },
        "model": {
          "type": [
            "string",
            "null"
          ]
        },
        "sandboxPolicy": {
          "anyOf": [
            {
              "oneOf": [
                {
                  "properties": {
                    "type": {
                      "enum": [
                        "dangerFullAccess"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "readOnly"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "allOf": [
                        {
                          "enum": [
                            "restricted",
                            "enabled"
                          ],
                          "type": "string"
                        }
                      ],
                      "default": "restricted"
                    },
                    "type": {
                      "enum": [
                        "externalSandbox"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "excludeSlashTmp": {
                      "default": false,
                      "type": "boolean"
                    },
                    "excludeTmpdirEnvVar": {
                      "default": false,
                      "type": "boolean"
                    },
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "workspaceWrite"
                      ],
                      "type": "string"
                    },
                    "writableRoots": {
                      "default": [],
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                }
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "threadId": {
          "type": "string"
        }
      },
      "required": [
        "input",
        "threadId"
      ]
    },
    "v2/TurnStartResponse.json": {
      "properties": {
        "turn": {
          "$ref": "#/definitions/Turn"
        }
      },
      "required": [
        "turn"
      ]
    },
    "v2/TurnInterruptParams.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "threadId",
        "turnId"
      ]
    },
    "v2/TurnInterruptResponse.json": {
      "properties": {},
      "required": []
    },
    "v2/ErrorNotification.json": {
      "properties": {
        "error": {
          "$ref": "#/definitions/TurnError"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        },
        "willRetry": {
          "type": "boolean"
        }
      },
      "required": [
        "error",
        "threadId",
        "turnId",
        "willRetry"
      ]
    },
    "v2/ThreadStartedNotification.json": {
      "properties": {
        "thread": {
          "$ref": "#/definitions/Thread"
        }
      },
      "required": [
        "thread"
      ]
    },
    "v2/TurnStartedNotification.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "turn": {
          "$ref": "#/definitions/Turn"
        }
      },
      "required": [
        "threadId",
        "turn"
      ]
    },
    "v2/TurnCompletedNotification.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "turn": {
          "$ref": "#/definitions/Turn"
        }
      },
      "required": [
        "threadId",
        "turn"
      ]
    },
    "v2/ItemStartedNotification.json": {
      "properties": {
        "item": {
          "$ref": "#/definitions/ThreadItem"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "item",
        "startedAtMs",
        "threadId",
        "turnId"
      ]
    },
    "v2/ItemCompletedNotification.json": {
      "properties": {
        "item": {
          "$ref": "#/definitions/ThreadItem"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "completedAtMs",
        "item",
        "threadId",
        "turnId"
      ]
    },
    "v2/ThreadTokenUsageUpdatedNotification.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "tokenUsage": {
          "properties": {
            "last": {
              "properties": {
                "cacheWriteInputTokens": {
                  "default": 0,
                  "format": "int64",
                  "type": "integer"
                },
                "cachedInputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "inputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "outputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "reasoningOutputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "totalTokens": {
                  "format": "int64",
                  "type": "integer"
                }
              },
              "required": [
                "cachedInputTokens",
                "inputTokens",
                "outputTokens",
                "reasoningOutputTokens",
                "totalTokens"
              ],
              "type": "object"
            },
            "modelContextWindow": {
              "format": "int64",
              "type": [
                "integer",
                "null"
              ]
            },
            "total": {
              "properties": {
                "cacheWriteInputTokens": {
                  "default": 0,
                  "format": "int64",
                  "type": "integer"
                },
                "cachedInputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "inputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "outputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "reasoningOutputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "totalTokens": {
                  "format": "int64",
                  "type": "integer"
                }
              },
              "required": [
                "cachedInputTokens",
                "inputTokens",
                "outputTokens",
                "reasoningOutputTokens",
                "totalTokens"
              ],
              "type": "object"
            }
          },
          "required": [
            "last",
            "total"
          ],
          "type": "object"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "threadId",
        "tokenUsage",
        "turnId"
      ]
    },
    "CommandExecutionRequestApprovalParams.json": {
      "properties": {
        "command": {
          "type": [
            "string",
            "null"
          ]
        },
        "cwd": {
          "anyOf": [
            {
              "$ref": "#/definitions/LegacyAppPathString"
            },
            {
              "type": "null"
            }
          ]
        },
        "itemId": {
          "type": "string"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "itemId",
        "startedAtMs",
        "threadId",
        "turnId"
      ]
    },
    "CommandExecutionRequestApprovalResponse.json": {
      "properties": {
        "decision": {
          "oneOf": [
            {
              "enum": [
                "accept"
              ],
              "type": "string"
            },
            {
              "enum": [
                "acceptForSession"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "acceptWithExecpolicyAmendment": {
                  "properties": {
                    "execpolicy_amendment": {
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "execpolicy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "acceptWithExecpolicyAmendment"
              ],
              "type": "object"
            },
            {
              "additionalProperties": false,
              "properties": {
                "applyNetworkPolicyAmendment": {
                  "properties": {
                    "network_policy_amendment": {
                      "properties": {
                        "action": {
                          "enum": [
                            "allow",
                            "deny"
                          ],
                          "type": "string"
                        },
                        "host": {
                          "type": "string"
                        }
                      },
                      "required": [
                        "action",
                        "host"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "network_policy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "applyNetworkPolicyAmendment"
              ],
              "type": "object"
            },
            {
              "enum": [
                "decline"
              ],
              "type": "string"
            },
            {
              "enum": [
                "cancel"
              ],
              "type": "string"
            }
          ]
        }
      },
      "required": [
        "decision"
      ]
    },
    "FileChangeRequestApprovalParams.json": {
      "properties": {
        "itemId": {
          "type": "string"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "itemId",
        "startedAtMs",
        "threadId",
        "turnId"
      ]
    },
    "FileChangeRequestApprovalResponse.json": {
      "properties": {
        "decision": {
          "oneOf": [
            {
              "enum": [
                "accept"
              ],
              "type": "string"
            },
            {
              "enum": [
                "acceptForSession"
              ],
              "type": "string"
            },
            {
              "enum": [
                "decline"
              ],
              "type": "string"
            },
            {
              "enum": [
                "cancel"
              ],
              "type": "string"
            }
          ]
        }
      },
      "required": [
        "decision"
      ]
    },
    "PermissionsRequestApprovalResponse.json": {
      "properties": {
        "permissions": {
          "properties": {
            "fileSystem": {
              "anyOf": [
                {
                  "properties": {
                    "entries": {
                      "items": {
                        "properties": {
                          "access": {
                            "enum": [
                              "read",
                              "write",
                              "deny"
                            ],
                            "type": "string"
                          },
                          "path": {
                            "oneOf": [
                              {
                                "properties": {
                                  "path": {
                                    "type": "string"
                                  },
                                  "type": {
                                    "enum": [
                                      "path"
                                    ],
                                    "type": "string"
                                  }
                                },
                                "required": [
                                  "path",
                                  "type"
                                ],
                                "type": "object"
                              },
                              {
                                "properties": {
                                  "pattern": {
                                    "type": "string"
                                  },
                                  "type": {
                                    "enum": [
                                      "glob_pattern"
                                    ],
                                    "type": "string"
                                  }
                                },
                                "required": [
                                  "pattern",
                                  "type"
                                ],
                                "type": "object"
                              },
                              {
                                "properties": {
                                  "type": {
                                    "enum": [
                                      "special"
                                    ],
                                    "type": "string"
                                  },
                                  "value": {
                                    "oneOf": [
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "root"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "minimal"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "project_roots"
                                            ],
                                            "type": "string"
                                          },
                                          "subpath": {
                                            "anyOf": [
                                              {
                                                "type": "string"
                                              },
                                              {
                                                "type": "null"
                                              }
                                            ]
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "tmpdir"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "slash_tmp"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "unknown"
                                            ],
                                            "type": "string"
                                          },
                                          "path": {
                                            "type": "string"
                                          },
                                          "subpath": {
                                            "anyOf": [
                                              {
                                                "type": "string"
                                              },
                                              {
                                                "type": "null"
                                              }
                                            ]
                                          }
                                        },
                                        "required": [
                                          "kind",
                                          "path"
                                        ],
                                        "type": "object"
                                      }
                                    ]
                                  }
                                },
                                "required": [
                                  "type",
                                  "value"
                                ],
                                "type": "object"
                              }
                            ]
                          }
                        },
                        "required": [
                          "access",
                          "path"
                        ],
                        "type": "object"
                      },
                      "type": [
                        "array",
                        "null"
                      ]
                    },
                    "globScanMaxDepth": {
                      "format": "uint",
                      "minimum": 1,
                      "type": [
                        "integer",
                        "null"
                      ]
                    },
                    "read": {
                      "items": {
                        "type": "string"
                      },
                      "type": [
                        "array",
                        "null"
                      ]
                    },
                    "write": {
                      "items": {
                        "type": "string"
                      },
                      "type": [
                        "array",
                        "null"
                      ]
                    }
                  },
                  "type": "object"
                },
                {
                  "type": "null"
                }
              ]
            },
            "network": {
              "anyOf": [
                {
                  "properties": {
                    "enabled": {
                      "type": [
                        "boolean",
                        "null"
                      ]
                    }
                  },
                  "type": "object"
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "type": "object"
        },
        "scope": {
          "allOf": [
            {
              "enum": [
                "turn",
                "session"
              ],
              "type": "string"
            }
          ],
          "default": "turn"
        }
      },
      "required": [
        "permissions"
      ]
    },
    "McpServerElicitationRequestResponse.json": {
      "properties": {
        "action": {
          "enum": [
            "accept",
            "decline",
            "cancel"
          ],
          "type": "string"
        },
        "content": {}
      },
      "required": [
        "action"
      ]
    },
    "ToolRequestUserInputResponse.json": {
      "properties": {
        "answers": {
          "additionalProperties": {
            "properties": {
              "answers": {
                "items": {
                  "type": "string"
                },
                "type": "array"
              }
            },
            "required": [
              "answers"
            ],
            "type": "object"
          },
          "type": "object"
        }
      },
      "required": [
        "answers"
      ]
    },
    "ApplyPatchApprovalResponse.json": {
      "properties": {
        "decision": {
          "oneOf": [
            {
              "enum": [
                "approved"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "approved_execpolicy_amendment": {
                  "properties": {
                    "proposed_execpolicy_amendment": {
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "proposed_execpolicy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "approved_execpolicy_amendment"
              ],
              "type": "object"
            },
            {
              "enum": [
                "approved_for_session"
              ],
              "type": "string"
            },
            {
              "enum": [
                "approved_mcp_policy_amendment"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "network_policy_amendment": {
                  "properties": {
                    "network_policy_amendment": {
                      "properties": {
                        "action": {
                          "enum": [
                            "allow",
                            "deny"
                          ],
                          "type": "string"
                        },
                        "host": {
                          "type": "string"
                        }
                      },
                      "required": [
                        "action",
                        "host"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "network_policy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "network_policy_amendment"
              ],
              "type": "object"
            },
            {
              "additionalProperties": false,
              "properties": {
                "denied": {
                  "properties": {
                    "rejection": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "rejection"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "denied"
              ],
              "type": "object"
            },
            {
              "enum": [
                "timed_out"
              ],
              "type": "string"
            },
            {
              "enum": [
                "abort"
              ],
              "type": "string"
            }
          ]
        }
      },
      "required": [
        "decision"
      ]
    },
    "ExecCommandApprovalResponse.json": {
      "properties": {
        "decision": {
          "oneOf": [
            {
              "enum": [
                "approved"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "approved_execpolicy_amendment": {
                  "properties": {
                    "proposed_execpolicy_amendment": {
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "proposed_execpolicy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "approved_execpolicy_amendment"
              ],
              "type": "object"
            },
            {
              "enum": [
                "approved_for_session"
              ],
              "type": "string"
            },
            {
              "enum": [
                "approved_mcp_policy_amendment"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "network_policy_amendment": {
                  "properties": {
                    "network_policy_amendment": {
                      "properties": {
                        "action": {
                          "enum": [
                            "allow",
                            "deny"
                          ],
                          "type": "string"
                        },
                        "host": {
                          "type": "string"
                        }
                      },
                      "required": [
                        "action",
                        "host"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "network_policy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "network_policy_amendment"
              ],
              "type": "object"
            },
            {
              "additionalProperties": false,
              "properties": {
                "denied": {
                  "properties": {
                    "rejection": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "rejection"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "denied"
              ],
              "type": "object"
            },
            {
              "enum": [
                "timed_out"
              ],
              "type": "string"
            },
            {
              "enum": [
                "abort"
              ],
              "type": "string"
            }
          ]
        }
      },
      "required": [
        "decision"
      ]
    }
  }
};
