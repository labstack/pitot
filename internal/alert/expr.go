package alert

import (
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"runtime/debug"
	"sort"
	"strings"

	"cel.dev/cel-go/cel"
	"cel.dev/cel-go/common"
	"cel.dev/cel-go/common/ast"
	"cel.dev/cel-go/common/types"
)

// Program is a compiled alert expression and its span-data requirements.
type Program struct {
	impl      cel.Program
	outbound  bool
	served    bool
	variables []string
}

func (p *Program) hasData(env Env) bool {
	if p.outbound && env.CallErrorRate == nil {
		return false
	}
	return env.ErrorRate != nil || p.outbound && !p.served
}

func (p *Program) primaryValue(env Env) float64 {
	value, _ := celActivation(env)[p.PrimaryVariable()].(float64)
	return value
}

// PrimaryVariable is the first numeric environment variable read by the expression.
func (p *Program) PrimaryVariable() string {
	if len(p.variables) == 0 {
		return ""
	}
	return p.variables[0]
}

// Variables returns the numeric environment variables read by the expression,
// in order of first appearance in the source.
func (p *Program) Variables() []string { return p.variables }

// alertCELEnv is the CEL environment shared by every compile. Each Env field
// is declared as a typed variable so the type checker rejects unknown names and
// non-boolean expressions at compile time. CrossTypeNumericComparisons lets a
// double variable be compared against an integer literal (e.g. `p95 > 500`)
// instead of forcing `p95 > 500.0`.
var alertCELEnv = mustAlertCELEnv()

func mustAlertCELEnv() *cel.Env {
	env, err := cel.NewEnv(
		cel.CrossTypeNumericComparisons(true),
		cel.Variable("error_rate", cel.DoubleType),
		cel.Variable("call_error_rate", cel.DoubleType),
		cel.Variable("p50", cel.DoubleType),
		cel.Variable("p95", cel.DoubleType),
		cel.Variable("throughput", cel.DoubleType),
		cel.Variable("log_count", cel.DoubleType),
		cel.Variable("z_score", cel.DoubleType),
		cel.Variable("health_score", cel.DoubleType),
		cel.Variable("error_rate_delta", cel.DoubleType),
		cel.Variable("p95_delta", cel.DoubleType),
		cel.Variable("throughput_delta", cel.DoubleType),
		cel.Variable(namespaceBinding, cel.StringType),
		cel.Variable("service", cel.StringType),
	)
	if err != nil {
		panic(fmt.Sprintf("alert: build CEL env: %v", err))
	}
	return env
}

// CompileExpression compiles a CEL expression against the alert environment and
// validates that it type-checks to a boolean.
func CompileExpression(expression string) (*Program, error) {
	if expression == "" {
		return nil, fmt.Errorf("expression must not be empty")
	}
	parsed, iss := parseAlertCEL(expression)
	if iss != nil && iss.Err() != nil {
		return nil, errors.New(issueMessage(iss.Errors()[0]))
	}
	checked, iss := checkAlertCEL(parsed)
	if iss != nil && iss.Err() != nil {
		return nil, errors.New(issueMessage(iss.Errors()[0]))
	}
	if checked.OutputType().Kind() != types.BoolKind {
		return nil, fmt.Errorf("expression must be a condition that is true or false, not a %s", checked.OutputType())
	}
	prog, err := alertCELEnv.Program(checked)
	if err != nil {
		return nil, fmt.Errorf("build program: %w", err)
	}
	out := &Program{impl: prog}
	tree := checked.NativeRep()
	offsets := map[string]int32{}
	for _, ident := range ast.MatchDescendants(ast.NavigateAST(tree), ast.KindMatcher(ast.IdentKind)) {
		if ident.Type().Kind() != types.DoubleKind || localIdentifier(ident) {
			continue
		}
		name := strings.TrimPrefix(ident.AsIdent(), ".")
		switch name {
		case "call_error_rate":
			out.outbound = true
		case "error_rate", "p50", "p95", "error_rate_delta", "p95_delta":
			out.served = true
		}
		// Macro expansion can reorder the AST, so order by source position.
		if offset, ok := tree.SourceInfo().GetOffsetRange(ident.ID()); ok {
			if previous, exists := offsets[name]; !exists || offset.Start < previous {
				offsets[name] = offset.Start
			}
		}
	}
	out.variables = make([]string, 0, len(offsets))
	for name := range offsets {
		out.variables = append(out.variables, name)
	}
	sort.Slice(out.variables, func(i, j int) bool { return offsets[out.variables[i]] < offsets[out.variables[j]] })
	return out, nil
}

// CEL macros can shadow the alert variables with a comprehension's local names.
func localIdentifier(ident ast.NavigableExpr) bool {
	name := ident.AsIdent()
	for child := ident; ; {
		parent, ok := child.Parent()
		if !ok {
			return false
		}
		if parent.Kind() == ast.ComprehensionKind {
			comp := parent.AsComprehension()
			switch child.ID() {
			case comp.LoopCondition().ID(), comp.LoopStep().ID():
				if name == comp.IterVar() || name == comp.IterVar2() || name == comp.AccuVar() {
					return true
				}
			case comp.Result().ID():
				if name == comp.AccuVar() {
					return true
				}
			}
		}
		child = parent
	}
}

// CEL reserves the standalone identifier "namespace". Use an equally wide
// qualified name so diagnostics keep their original columns. Only rewrite
// tokens the CEL parser itself flags, preserving strings, comments and fields.
const namespaceBinding = "target.ns"

func parseAlertCEL(expression string) (*cel.Ast, *cel.Issues) {
	parsed, issues := alertCELEnv.Parse(expression)
	if issues == nil || !strings.Contains(expression, "namespace") {
		return parsed, issues
	}
	var rewritten []rune
	source := common.NewTextSource(expression)
	for _, issue := range issues.Errors() {
		if issue.Message != "reserved identifier: namespace" {
			continue
		}
		offset, ok := source.LocationOffset(issue.Location)
		if !ok {
			continue
		}
		if rewritten == nil {
			rewritten = []rune(expression)
		}
		start := int(offset)
		if start >= 0 && start+len("namespace") <= len(rewritten) && string(rewritten[start:start+len("namespace")]) == "namespace" {
			copy(rewritten[start:], []rune(namespaceBinding))
		}
	}
	if rewritten != nil {
		return alertCELEnv.Parse(string(rewritten))
	}
	return parsed, issues
}

// CEL supports mixed numeric equality at runtime, but its checker requires
// identical operand types. Let the native evaluator compare exactly the
// numeric pairs rejected by the checker, including counts compared to 0.
func checkAlertCEL(parsed *cel.Ast) (*cel.Ast, *cel.Issues) {
	checked, issues := alertCELEnv.Check(parsed)
	if issues == nil {
		return checked, nil
	}
	mixed := map[int64]bool{}
	for _, issue := range issues.Errors() {
		if mixedNumericEquality.MatchString(issue.Message) {
			mixed[issue.ExprID] = true
		}
	}
	if len(mixed) == 0 {
		return checked, issues
	}
	tree := parsed.NativeRep()
	factory := ast.NewExprFactory()
	next := ast.MaxID(tree)
	ast.PreOrderVisit(tree.Expr(), ast.NewExprVisitor(func(e ast.Expr) {
		if !mixed[e.ID()] || e.Kind() != ast.CallKind {
			return
		}
		call := e.AsCall()
		args := call.Args()
		e.SetKindCase(factory.NewCall(e.ID(), call.FunctionName(), factory.NewCall(next, "dyn", args[0]), args[1]))
		next++
	}))
	return alertCELEnv.Check(parsed)
}

var (
	mixedNumericEquality = regexp.MustCompile(`^found no matching overload for '_(==|!=)_' applied to '\((double, int|int, double)\)'$`)
	undeclared           = regexp.MustCompile(`^undeclared reference to '([^']*)'.*$`)
	overload             = regexp.MustCompile(`^found no matching overload for '_?([^']*?)_?' applied to '\((.*)\)'.*$`)
	expecting            = regexp.MustCompile(` expecting .*$`)
)

// issueMessage turns a CEL issue into one short sentence with its position,
// without the parser's token lists.
func issueMessage(e *cel.Error) string {
	message := expecting.ReplaceAllString(e.Message, "")
	message = strings.ReplaceAll(message, "mismatched input '<EOF>'", "the expression ends too early")
	message = undeclared.ReplaceAllString(message, "Unknown variable $1")
	message = overload.ReplaceAllString(message, "Operator $1 does not apply to $2")
	message, detail, found := strings.Cut(message, ": ")
	position := fmt.Sprintf(" at column %d", e.Location.Column()+1)
	if e.Location.Line() > 1 {
		position = fmt.Sprintf(" at line %d, column %d", e.Location.Line(), e.Location.Column()+1)
	}
	if found {
		return message + position + ": " + detail
	}
	return message + position
}

// celActivation binds the CEL variables to an Env's values. The keys must
// stay in sync with the cel.Variable declarations in mustAlertCELEnv above;
// TestEnvVariablesDeclaredAndBound enforces that against the Env `expr`
// field tags, so a drift fails the build instead of silently breaking a rule at
// eval time.
func celActivation(env Env) map[string]any {
	return map[string]any{
		"error_rate":       nullableNumber(env.ErrorRate),
		"call_error_rate":  nullableNumber(env.CallErrorRate),
		"p50":              nullableNumber(env.P50),
		"p95":              nullableNumber(env.P95),
		"throughput":       env.Throughput,
		"log_count":        env.LogCount,
		"z_score":          env.ZScore,
		"health_score":     env.HealthScore,
		"error_rate_delta": nullableNumber(env.ErrorRateDelta),
		"p95_delta":        nullableNumber(env.P95Delta),
		"throughput_delta": env.ThroughputDelta,
		"service":          env.Service,
		namespaceBinding:   env.Namespace,
	}
}

func nullableNumber(value *float64) any {
	if value == nil {
		return nil
	}
	return *value
}

// EvalExpression runs a compiled program with the given environment.
func EvalExpression(prog *Program, env Env) (bool, error) {
	out, _, err := prog.impl.Eval(celActivation(env))
	if err != nil {
		return false, fmt.Errorf("eval expression: %w", err)
	}
	b, ok := out.Value().(bool)
	if !ok {
		return false, fmt.Errorf("expression result is not bool: %T", out.Value())
	}
	return b, nil
}

// SafeEval wraps EvalExpression with panic recovery, logging unexpected panics
// via slog. Returns false on panic.
func SafeEval(prog *Program, env Env) (result bool, err error) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("alert: expression eval panic", "panic", r, "stack", string(debug.Stack()))
			err = fmt.Errorf("expression eval panicked: %v", r)
		}
	}()
	return EvalExpression(prog, env)
}
