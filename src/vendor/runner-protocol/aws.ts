// aws cli en lectura (t#385, daemon con capability read_shell): lo que el server compone como
// `Bash(aws <servicio> <operación>*)` en un run de lectura y lo que el daemon acepta de esos patrones.

import { AWS_READ_OPERATIONS } from './aws-read-operations.js';

// identidad aws por defecto de la máquina (t#495, M5): una clave que el usuario expone a mano en el daemon (`resource
// add aws default`), nunca implícita. el daemon la anuncia (LegacyClaimAwsDefault en el cable legacy, una clave más de
// `aws` en los resources[] de v0) y el toolset_v1 la concede a un run SIN cuenta: read en uno de lectura con la aws en
// lectura, full en uno con Bash entero. una cuenta del run que la máquina no anuncia no cae en ella (aws_strict).
export const RUNNER_AWS_DEFAULT_KEY = 'default';

// read quita el deny de Bash entero y permite SOLO `aws <servicio> <operación>*` con las operaciones de la tabla
// (AGENT_AWS_READ_OPERATIONS, R1b: hasta 0.39 eran verbos de lectura por prefijo). verificado con el cli 2.1.282: un
// patrón fijado en servicio + operación aguanta `;` `&&` `&` `$()` `<()`, redirecciones, pipes a comandos no aprobados y
// `VAR=… aws`. un comodín ANTES de la operación NO (`aws * list-*` casó `aws s3 rm s3://b --recursive --exclude
// list-x`): por eso los servicios van enumerados. sin el deny de Bash, el clasificador del cli auto-aprueba además sus
// comandos de solo lectura en el cwd (cat, grep, jq, git log|diff|status) y bloqueó los 16 vectores de ejecución o
// escritura probados (npm run, git -c core.pager, rg --pre, awk system(), sort -o, find -exec…).
// los nombres de servicio son los de la cli (s3api, configservice, deploy), no los de botocore.
export const AGENT_AWS_READ_SERVICES = [
  'acm', 'apigateway', 'apigatewayv2', 'application-autoscaling', 'apprunner', 'appsync', 'athena',
  'autoscaling', 'backup', 'batch', 'budgets', 'ce', 'cloudformation', 'cloudfront', 'cloudtrail',
  'cloudwatch', 'codebuild', 'codepipeline', 'cognito-idp', 'compute-optimizer', 'configservice',
  'deploy', 'docdb', 'dynamodb', 'ec2', 'ecr', 'ecs', 'efs', 'eks', 'elasticache', 'elasticbeanstalk',
  'elb', 'elbv2', 'es', 'events', 'firehose', 'glue', 'guardduty', 'health', 'iam', 'inspector2',
  'kafka', 'kinesis', 'kms', 'lambda', 'logs', 'memorydb', 'mq', 'neptune', 'opensearch',
  'organizations', 'pipes', 'pricing', 'rds', 'redshift', 'resourcegroupstaggingapi', 'route53',
  's3api', 'scheduler', 'secretsmanager', 'securityhub', 'service-quotas', 'ses', 'sesv2', 'sns',
  'sqs', 'ssm', 'stepfunctions', 'transfer', 'wafv2', 'xray',
] as const;
// lecturas que no siguen la convención de verbos (describe-, list-, get-, batch-get-): servicio + operación exacta, también
// en la tabla (s3 y sts entran en ella solo por estas). el server las nombra en el prompt.
export const AGENT_AWS_READ_COMMANDS = [
  'logs filter-log-events',
  'logs tail',
  'logs start-query',
  's3 ls',
  's3api head-object',
  's3api head-bucket',
  'cloudtrail lookup-events',
  'dynamodb query',
  'dynamodb scan',
  'rds download-db-log-file-portion',
  'sts get-caller-identity',
  'sts get-access-key-info',
] as const;
// lecturas que se niegan aunque casen con un verbo (deny gana a allow), por PREFIJO de operación:
// nunca por flag, la aws cli acepta abreviaturas (`--with-d` = `--with-decryption`) y
// --cli-input-json. secret stores y credenciales (entregan secretos, no estado) + escritores de
// fichero local (payload blob → la cli exige un outfile). ssm get-parameter cubre get-parameters,
// -by-path e -history; s3api get-object cubre get-object-torrent (y de paso sus subrecursos).
// el prefijo es el del patrón `Bash(aws <servicio> <operación>*)` que montan el server y el daemon (el `*` pegado
// alarga la operación), y el daemon vendoriza esta lista: ampliarla le llega al re-vendorizar.
// P2 (revisión de seguridad): las lecturas con forma de estado que devuelven la config con sus secretos (variables de
// entorno en claro, plantillas con parámetros): lambda get-function cubre también get-function-configuration (sus
// variables de entorno) y el resto de get-function-*; cloudformation get-template cubre get-template-summary. luego,
// las mismas variables por otras lecturas (listados, tareas, jobs, builds), el user data y la consola de arranque, las
// entradas y salidas de ejecuciones y lo que acuña credenciales con un verbo de lectura. algunos servicios no están en
// AGENT_AWS_READ_SERVICES: el deny es la red por si el allow los suma o si solo acota el verbo (el claim del cable
// legacy del daemon sin el render de toolset_v1 acepta cualquier servicio). lista cerrada en P2: lo que quede lo
// cierra una allowlist de operaciones por servicio, no más prefijos.
// R1b (la tabla): sus descartes por riesgo también van aquí cuando su prefijo no niega una operación de la tabla (si
// no, quedan fuera solo de ella: codepipeline get-pipeline, cloudformation describe-stack-set y describe-stack-resource,
// cloudfront list-distributions, ssm describe-association y get-patch-baseline, athena get-session;
// tras la revisión por clase, eks describe-addon, sus valores de config, y guardduty get-findings, las líneas de comando
// de los procesos y los parámetros de las llamadas a kubernetes).
// así el deny sigue siendo la red de un daemon o un server de antes de la tabla, y la del `*` pegado (una operación que
// alarga una de la tabla).
export const AGENT_AWS_READ_DENIED_COMMANDS = [
  'secretsmanager get-secret-value',
  'secretsmanager batch-get-secret-value',
  'ssm get-parameter',
  'ecr get-login-password',
  'ecr get-authorization-token',
  'eks get-token',
  'redshift get-cluster-credentials',
  'ec2 get-password-data',
  'cognito-idp describe-user-pool-client',
  'apigateway get-api-key',
  'appsync list-api-keys',
  'glue get-connection',
  's3api get-object',
  'apigateway get-export',
  'apigateway get-sdk',
  'appsync get-introspection-schema',
  'cloudfront get-function',
  'lambda get-function',
  'ecs describe-task-definition',
  'batch describe-job-definitions',
  'codebuild batch-get-projects',
  'elasticbeanstalk describe-configuration-settings',
  'cloudformation get-template',
  // variables de entorno en la config.
  'lambda list-functions',
  'lambda list-versions-by-function',
  'ecs describe-tasks',
  'batch describe-jobs',
  // cubre batch-get-builds y batch-get-build-batches.
  'codebuild batch-get-build',
  'apprunner describe-service',
  'amplify get-branch',
  'amplify list-branches',
  'amplify get-app',
  'amplify list-apps',
  'sagemaker describe-training-job',
  // user data de arranque.
  'ec2 describe-instance-attribute',
  'ec2 describe-launch-template-versions',
  'autoscaling describe-launch-configurations',
  'ec2 get-launch-template-data',
  // la salida de consola de la instancia (el arranque suele volcar secretos).
  'ec2 get-console-output',
  'ec2 get-console-screenshot',
  // argumentos, entradas y salidas de ejecuciones: glue get-job cubre get-jobs y get-job-run(s).
  'glue get-job',
  'ssm get-command-invocation',
  'ssm list-command-invocations',
  'stepfunctions describe-execution',
  'stepfunctions get-execution-history',
  'scheduler get-schedule',
  // glue get-trigger cubre get-triggers.
  'glue batch-get-jobs',
  'glue get-trigger',
  'glue batch-get-triggers',
  // parámetros de comandos, automatizaciones y tareas de mantenimiento (TaskParameters).
  'ssm list-commands',
  'ssm get-automation-execution',
  'ssm describe-automation-executions',
  'ssm get-maintenance-window-task',
  'ssm get-maintenance-window-execution-task',
  'ssm describe-maintenance-window-tasks',
  'ssm describe-maintenance-window-execution-task-invocations',
  'ssm describe-automation-step-executions',
  // glue get-workflow cubre get-workflow-run, -run-properties y -runs.
  'glue get-workflow',
  'glue batch-get-workflows',
  // la LaunchSpecification con su UserData.
  'ec2 describe-spot-instance-requests',
  'ec2 describe-spot-fleet-requests',
  // la entrada que se manda al destino.
  'events list-targets-by-rule',
  'pipes describe-pipe',
  // no es una lectura: saca una tarea de la cola.
  'stepfunctions get-activity-task',
  // descargas firmadas: el código de la capa, las capas de la imagen (su config lleva el ENV).
  'lambda get-layer-version',
  'ecr get-download-url-for-layer',
  // las variables de stage (apigateway get-stage cubre get-stages) y los endpoints http con su token.
  'apigateway get-stage',
  'apigatewayv2 get-stage',
  'sns list-subscriptions',
  'sns get-subscription-attributes',
  // acuñan credenciales con un verbo de lectura.
  'sts get-session-token',
  'sts get-federation-token',
  'codeartifact get-authorization-token',
  'sts get-web-identity-token',
  'ecr-public get-login-password',
  'ecr-public get-authorization-token',
  'sso get-role-credentials',
  'cognito-identity get-credentials-for-identity',
  'cognito-identity get-open-id-token',
  'redshift-serverless get-credentials',
  'lightsail get-instance-access-details',
  // R1b: credenciales, claves y tokens (los valores de las api keys de un plan o de la integración de captcha de waf,
  // los secretos de un proveedor de identidad, de un trust provider o de una conexión de eventbridge, las claves
  // precompartidas de la vpn, la firma de subida de un bundle, urls prefirmadas de importación, licencias, el token del
  // hec de splunk) y lo que los acuña.
  'apigateway get-usage-plan-key',
  'wafv2 get-decrypted-api-key',
  'wafv2 list-api-keys',
  'cognito-idp describe-identity-provider',
  'cognito-idp get-identity-provider-by-identifier',
  'ec2 describe-verified-access-trust-providers',
  'events describe-connection',
  'ec2 describe-vpn-connections',
  'ec2 get-vpn-connection-device-sample-configuration',
  'ec2 describe-bundle-tasks',
  'ec2 describe-conversion-tasks',
  'ec2 describe-import-image-tasks',
  'ec2 describe-import-snapshot-tasks',
  'eks describe-eks-anywhere-subscription',
  'eks list-eks-anywhere-subscriptions',
  'firehose describe-delivery-stream',
  'codepipeline get-job-details',
  'codepipeline get-third-party-job-details',
  'codepipeline list-webhooks',
  'inspector2 get-code-security-integration',
  'iam list-virtual-mfa-devices',
  'cognito-idp get-tokens-from-refresh-token',
  'ssm get-access-token',
  'kms get-parameters-for-import',
  // no es una lectura: manda un código a la persona.
  'cognito-idp get-user-attribute-verification-code',
  // variables de entorno y argumentos.
  'appsync get-graphql-api-environment-variables',
  'codebuild batch-get-sandboxes',
  'batch describe-service-job',
  'glue get-dev-endpoint',
  'glue batch-get-dev-endpoints',
  'glue get-session',
  'glue list-sessions',
  // entradas, salidas y variables de ejecuciones; la salida de comandos y sentencias.
  'codepipeline get-pipeline-execution',
  'codepipeline list-action-executions',
  'codepipeline list-rule-executions',
  'codebuild batch-get-command-executions',
  'codebuild list-command-executions-for-sandbox',
  'glue get-statement',
  'glue list-statements',
  'ssm list-association-versions',
  // la config entera de un recurso (la de una función o una task definition lleva sus variables): los configuration
  // items de config, los hallazgos con el detalle del recurso, lo que lee el drift, la plantilla generada desde los
  // recursos vivos, los metadatos de restauración y los fragmentos de código de un hallazgo (también secretos en claro).
  'configservice get-resource-config-history',
  'configservice batch-get-resource-config',
  'configservice get-aggregate-resource-config',
  'configservice batch-get-aggregate-resource-config',
  'securityhub get-findings',
  'securityhub get-resources-v2',
  'cloudformation describe-stack-resource-drifts',
  'cloudformation get-generated-template',
  'backup get-recovery-point-restore-metadata',
  'backup get-restore-job-metadata',
  'backup get-restore-testing-selection',
  'inspector2 batch-get-code-snippet',
  // las cabeceras que cloudfront manda al origen (su valor suele ser el secreto que el origen comprueba): get-distribution
  // cubre también su config y los tenants (sus parámetros).
  'cloudfront get-distribution',
  'cloudfront list-distributions-by-anycast-ip-list-id',
  'cloudfront list-distributions-by-connection-mode',
  'cloudfront list-distributions-by-realtime-log-config',
  'cloudfront list-distributions-by-web-acl-id',
  // R1b, la revisión por clase (lo que el usuario escribe en la config y suele llevar literales): las cabeceras y
  // plantillas de una integración de api gateway (también dentro de un método o de los recursos con `--embed`), los
  // webhooks de un api destination (la url lleva el token), el config xml de un broker, las cabeceras de staging de
  // cloudfront y el perfil de autenticación de redshift.
  'apigateway get-integration',
  'apigateway get-method',
  'apigateway get-resource',
  'apigatewayv2 get-integration',
  'events describe-api-destination',
  'events list-api-destinations',
  'mq describe-configuration-revision',
  'cloudfront get-continuous-deployment-policy',
  'cloudfront list-continuous-deployment-policies',
  'redshift describe-authentication-profiles',
  // los campos de oauth de las acciones de un listener (el shape lleva el client secret de oidc; aws no documenta que
  // la lectura lo omita) y el enlace de autorización de un conector de security hub.
  'elbv2 describe-listeners',
  'elbv2 describe-rules',
  'securityhub get-connector-v2',
  // parámetros con valor: los de una stack y sus overrides, sus salidas exportadas, las propiedades de sus eventos, de
  // un change set y del drift de una instancia, los de una remediación, un blueprint o un update de eks (los valores de
  // config de un add-on), las opciones de un option group (contraseñas de un agente) y las de un entorno de beanstalk.
  'cloudformation describe-stacks',
  'cloudformation describe-stack-instance',
  'cloudformation list-exports',
  'cloudformation describe-stack-events',
  'cloudformation describe-change-set',
  'cloudformation list-stack-instance-resource-drifts',
  'configservice describe-remediation-configurations',
  'glue get-blueprint-run',
  'eks describe-update',
  'rds describe-option-groups',
  'elasticbeanstalk describe-configuration-options',
  'athena get-data-catalog',
  // código y definiciones con literales: resolvers, funciones y handlers de appsync, una máquina de estados, un
  // documento de ssm (y sus valores por defecto) o el contenido de una asociación, el código de un cálculo de athena y
  // las reglas de waf (sus byte match comparan la cabecera secreta que pone cloudfront).
  'appsync get-resolver',
  'appsync list-resolvers',
  'appsync get-function',
  'appsync list-functions',
  'appsync get-channel-namespace',
  'appsync list-channel-namespaces',
  'stepfunctions describe-state-machine',
  'ssm get-document',
  'ssm describe-document',
  'ssm describe-effective-instance-associations',
  'athena get-calculation-execution-code',
  'wafv2 get-web-acl',
  'wafv2 get-rule-group',
  'wafv2 get-regex-pattern-set',
  // datos de usuario: las peticiones de muestra de waf (sus cabeceras, Authorization incluida), los atributos de los
  // usuarios de cognito y la url prefirmada de su importación, los endpoints de sns (tokens de dispositivo y datos del
  // usuario) y los atributos de sus aplicaciones también en su lista, los teléfonos que se dieron de baja, los contactos
  // de ses, sus destinatarios suprimidos y los de un mensaje, el inventario de ssm (valores del registro) y los datos de
  // un opsitem o de una app.
  'wafv2 get-sampled-requests',
  'cognito-idp list-users',
  'cognito-idp describe-user-import-job',
  'cognito-idp list-user-import-jobs',
  'sns get-endpoint-attributes',
  'sns get-platform-application-attributes',
  'sns list-endpoints-by-platform-application',
  'sns list-platform-applications',
  'sns list-phone-numbers-opted-out',
  'sesv2 get-contact',
  'sesv2 list-contacts',
  'sesv2 list-suppressed-destinations',
  'sesv2 get-suppressed-destination',
  'sesv2 get-message-insights',
  'ssm get-inventory',
  'ssm list-inventory-entries',
  'ssm get-ops-item',
  'ssm describe-ops-items',
  'ssm get-ops-metadata',
] as const;

// el patrón de la aws cli tal como lo rinden el server y el daemon.
const AWS_READ_RULE_RE = /^Bash\(aws ([a-z0-9-]+) ([a-z0-9-]+)\*\)$/;

/** las operaciones de lectura de cada servicio de la cli (aws-read-operations.ts): el allow, exacto. */
export const AGENT_AWS_READ_OPERATIONS: Readonly<Record<string, readonly string[]>> = AWS_READ_OPERATIONS;

// `<servicio> <operación>` a su patrón del cli.
const awsBash = (command: string): string => `Bash(aws ${command}*)`;

/** la regla del cli de una lectura: `Bash(aws <servicio> <operación>*)`. el `*` pegado alarga los argumentos y también
 *  el nombre de la operación: ninguna operación real que alargue una de la tabla queda fuera de ella y del deny. */
export const awsReadRule = (service: string, operation: string): string => awsBash(`${service} ${operation}`);

/** ¿`aws <servicio> <operación>` es una lectura permitida? exacta en la tabla y sin casar con el deny (por prefijo). */
export const awsReadAllowed = (service: string, operation: string): boolean =>
  Object.hasOwn(AGENT_AWS_READ_OPERATIONS, service) &&
  AGENT_AWS_READ_OPERATIONS[service]!.includes(operation) &&
  !AGENT_AWS_READ_DENIED_COMMANDS.some((denied) => `${service} ${operation}`.startsWith(denied));

/** el allow de la aws en lectura que rinden el server y el daemon (en el orden de la tabla). */
export const AGENT_AWS_READ_RULES: readonly string[] = Object.entries(AGENT_AWS_READ_OPERATIONS).flatMap(([service, operations]) =>
  operations.map((operation) => awsReadRule(service, operation)),
);

/** su deny (gana al allow), en el orden de AGENT_AWS_READ_DENIED_COMMANDS. */
export const AGENT_AWS_READ_DENIED_RULES: readonly string[] = AGENT_AWS_READ_DENIED_COMMANDS.map(awsBash);

/** el matcher que comparten server y daemon: las reglas de AGENT_AWS_READ_RULES que caben en una `Bash(aws <servicio>
 *  <prefijo>*)` rendida por un server de cualquier versión. una de la tabla se devuelve a sí misma; una de verbo de antes
 *  de 0.40 (`Bash(aws ec2 describe-*)`) da las de la tabla de su servicio que empiezan por su prefijo. cada una permite un
 *  subconjunto de lo que permitía la de entrada: nunca más de lo que pidió el server ni nada fuera de la tabla. [] = no
 *  es una lectura de la tabla (otra forma, un servicio que no está, una operación negada). */
export function awsReadRulesWithin(rule: string): string[] {
  const [, service = '', prefix = ''] = AWS_READ_RULE_RE.exec(rule) ?? [];
  if (!Object.hasOwn(AGENT_AWS_READ_OPERATIONS, service)) return [];
  return AGENT_AWS_READ_OPERATIONS[service]!.filter((operation) => operation.startsWith(prefix) && awsReadAllowed(service, operation)).map((operation) =>
    awsReadRule(service, operation),
  );
}
